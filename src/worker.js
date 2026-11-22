// corporate-push: "Yes, notify me when the game begins" service.
// Cloudflare Worker + D1. Routes:
//   GET  /vapid-public   public key for the browser (allow-listed origins)
//   POST /subscribe      save a browser for one scope (allow-listed origins)
//   POST /unsubscribe    delete it again (allow-listed origins)
//   POST /send           admin key: send to one scope, one page of up to 40 browsers at a time
//   POST /purge          admin key: delete every row of one game (called when the game's data is deleted)
//   scheduled (hourly)   delete dead (404/410) rows and game rows past their end time

import { sendWebPush, validVapidSubject } from './webpush.js';
import {
  HttpError,
  MAX_ADMIN_BODY,
  MAX_PUBLIC_BODY,
  allowedOrigin,
  assertOnlyKeys,
  checkAdminKey,
  corsHeaders,
  createMemoryLimiter,
  fail,
  networkKey,
  parseScope,
  readJsonBody,
  validateSubscriptionKeys,
  GENERIC,
} from './security.js';
import * as store from './store.js';

// Free plan allows 50 outside calls per request, so one /send page stays well below it.
const MAX_PAGE = 40;
const TITLE_MAX = 80;
const BODY_MAX = 200;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(status, obj, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

function errorResponse(err, extra) {
  const status = err instanceof HttpError ? err.status : 500;
  return json(status, { error: GENERIC[status] || GENERIC[500] }, extra);
}

function intEnv(v, dflt) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export function createWorker(deps = {}) {
  const nowFn = deps.now ?? (() => Date.now());
  const pushFetch = deps.pushFetch ?? ((url, init) => fetch(url, init));
  const memoryLimiter = createMemoryLimiter();

  async function rateLimit(request, env, kind) {
    const key = `${kind}:${networkKey(request.headers.get('CF-Connecting-IP'))}`;
    const binding = kind === 'admin' ? env.RATE_LIMIT_ADMIN : env.RATE_LIMIT_PUBLIC;
    if (binding && typeof binding.limit === 'function') {
      const { success } = await binding.limit({ key });
      if (!success) throw fail(429);
      return;
    }
    const limit = kind === 'admin' ? intEnv(env.RATE_LIMIT_ADMIN_PER_MIN, 30) : intEnv(env.RATE_LIMIT_PUBLIC_PER_MIN, 120);
    if (!memoryLimiter.hit(key, limit, 60_000, nowFn())) throw fail(429);
  }

  // ---------- public routes ----------

  async function handlePublic(request, env, url, origin) {
    const cors = corsHeaders(origin);
    const path = url.pathname;

    if (path === '/vapid-public') {
      if (request.method !== 'GET') throw fail(405);
      if (!env.VAPID_PUBLIC) throw fail(500);
      return json(200, { key: env.VAPID_PUBLIC }, cors);
    }

    if (request.method !== 'POST') throw fail(405);
    const body = await readJsonBody(request, MAX_PUBLIC_BODY);

    if (path === '/subscribe') {
      assertOnlyKeys(body, ['subscription', 'scope', 'expires_at']);
      const { site, scopeId } = parseScope(body.scope);
      const sub = body.subscription;
      if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) throw fail(400);
      assertOnlyKeys(sub, ['endpoint', 'keys', 'expirationTime']);
      const { endpoint, p256dh, auth } = await validateSubscriptionKeys(sub);

      let expiresAt = null;
      const now = nowFn();
      if (site === 'game') {
        if (body.expires_at !== undefined && !Number.isFinite(body.expires_at)) throw fail(400);
        expiresAt = store.gameExpiry(body.expires_at, now);
      } else if (body.expires_at !== undefined) {
        throw fail(400);
      }
      const r = await store.upsertSubscription(env.DB, { endpoint, p256dh, auth, site, scopeId, expiresAt }, now);
      if (r.full) throw fail(400);
      return json(200, { ok: true }, cors); // same answer for new and repeat: idempotent
    }

    if (path === '/unsubscribe') {
      assertOnlyKeys(body, ['endpoint', 'scope']);
      if (typeof body.endpoint !== 'string' || body.endpoint.length > 1024) throw fail(400);
      if (body.scope === undefined) {
        await store.deleteSubscription(env.DB, { endpoint: body.endpoint, all: true });
      } else {
        const { site, scopeId } = parseScope(body.scope);
        await store.deleteSubscription(env.DB, { endpoint: body.endpoint, site, scopeId });
      }
      return json(200, { ok: true }, cors); // never tells whether a row existed
    }

    throw fail(404);
  }

  // ---------- admin routes ----------

  async function handleAdmin(request, env, url) {
    if (request.method !== 'POST') throw fail(405);
    await rateLimit(request, env, 'admin');
    if (!(await checkAdminKey(request, env))) throw fail(401);
    const body = await readJsonBody(request, MAX_ADMIN_BODY);

    if (url.pathname === '/purge') {
      assertOnlyKeys(body, ['scope']);
      const { site, scopeId } = parseScope(body.scope);
      if (site !== 'game') throw fail(400);
      const deleted = await store.deleteGameScope(env.DB, scopeId);
      return json(200, { ok: true, deleted });
    }

    // /send
    assertOnlyKeys(body, ['scope', 'kind', 'title', 'body', 'url', 'ttl', 'limit', 'after_id', 'campaign', 'dry_run']);
    const { site, scopeId } = parseScope(body.scope);
    // Purpose limit: game and console = "game begins" only. Home = announcements, max 2 a week.
    const kind = body.kind;
    if (kind !== (site === 'home' ? 'announcement' : 'game_begins')) throw fail(400);

    const now = nowFn();
    const dryRun = body.dry_run === true;
    if (dryRun) {
      return json(200, { ok: true, dry_run: true, recipients: await store.countLive(env.DB, { site, scopeId }, now) });
    }

    if (!validVapidSubject(env.VAPID_SUBJECT) || !env.VAPID_PUBLIC || !env.VAPID_PRIVATE) throw fail(500);
    const { title, body: text, url: target } = body;
    if (typeof title !== 'string' || title.length < 1 || title.length > TITLE_MAX) throw fail(400);
    if (typeof text !== 'string' || text.length < 1 || text.length > BODY_MAX) throw fail(400);
    if (typeof target !== 'string' || target.length > 500) throw fail(400);
    let targetUrl;
    try {
      targetUrl = new URL(target);
    } catch {
      throw fail(400);
    }
    if (!allowedOrigin(targetUrl.origin, env)) throw fail(400);

    const limit = body.limit === undefined ? MAX_PAGE : body.limit;
    const afterId = body.after_id === undefined ? 0 : body.after_id;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw fail(400);
    if (!Number.isInteger(afterId) || afterId < 0) throw fail(400);
    const defaultTtl = site === 'home' ? 86400 : 3600;
    const ttl = body.ttl === undefined ? defaultTtl : body.ttl;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw fail(400);

    const scope = body.scope;
    let campaign = null;
    if (site === 'home') {
      if (afterId === 0) {
        if ((await store.homeSendsThisWeek(env.DB, now)) >= store.HOME_MAX_PER_WEEK) throw fail(429);
        campaign = await store.logSend(env.DB, scope, kind, now);
      } else {
        // Next page of a send that already started: it must name that send.
        if (!Number.isInteger(body.campaign) || !(await store.campaignExists(env.DB, body.campaign, scope, now))) throw fail(400);
        campaign = body.campaign;
      }
    }

    const rows = await store.selectPage(env.DB, { site, scopeId, afterId, limit }, now);
    const payload = JSON.stringify({ title, body: text, url: targetUrl.href, tag: scope });
    const vapid = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC, privateKey: env.VAPID_PRIVATE };
    const authCache = new Map();

    const results = await Promise.all(
      rows.map((row) =>
        sendWebPush({
          subscription: row,
          payload,
          vapid,
          ttl,
          urgency: site === 'home' ? 'low' : 'high',
          fetchImpl: pushFetch,
          nowMs: now,
          authCache,
        }).catch(() => ({ status: 0 })),
      ),
    );

    const okIds = [];
    const goneIds = [];
    let failed = 0;
    results.forEach((r, i) => {
      if (r.status >= 200 && r.status < 300) okIds.push(rows[i].id);
      else if (r.status === 404 || r.status === 410) goneIds.push(rows[i].id);
      else failed += 1;
    });
    await store.markResults(env.DB, { okIds, goneIds }, now);

    return json(200, {
      ok: true,
      sent: okIds.length,
      gone: goneIds.length,
      failed,
      campaign,
      next_after_id: rows.length === limit ? rows[rows.length - 1].id : null,
    });
  }

  // ---------- entry points ----------

  async function handleFetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/send' || path === '/purge') return await handleAdmin(request, env, url);

      if (path !== '/vapid-public' && path !== '/subscribe' && path !== '/unsubscribe') throw fail(404);

      const origin = request.headers.get('Origin');
      // The public key may also be read without an Origin (monitoring, curl). Everything else needs one.
      const originRequired = !(path === '/vapid-public' && request.method === 'GET' && origin === null);
      if (originRequired && !allowedOrigin(origin, env)) throw fail(403);

      await rateLimit(request, env, 'public');

      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...corsHeaders(origin), 'Cache-Control': 'no-store' } });
      return await handlePublic(request, env, url, origin);
    } catch (err) {
      if (!(err instanceof HttpError)) console.error('push-worker error', err?.name || 'unknown'); // class name only, never data
      const origin = request.headers.get('Origin');
      const cors = origin && allowedOrigin(origin, env) && path !== '/send' && path !== '/purge' ? corsHeaders(origin) : {};
      return errorResponse(err, cors);
    }
  }

  async function scheduled(_event, env) {
    try {
      const r = await store.purge(env.DB, nowFn());
      console.log(`push-worker purge: gone=${r.gone} expired=${r.expired}`); // counts only
      return r;
    } catch (err) {
      console.error('push-worker purge failed', err?.name || 'unknown');
      throw err;
    }
  }

  return { fetch: handleFetch, scheduled };
}

export default createWorker();
