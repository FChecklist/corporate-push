// corporate-push: "Yes, notify me when the game begins" service.
// Cloudflare Worker + D1. Routes:
//   GET  /vapid-public   public key for the browser (allow-listed origins)
//   POST /subscribe      save a browser for one scope (allow-listed origins)
//   POST /unsubscribe    delete it again (allow-listed origins)
//   POST /send           admin key: send to one scope, one page of up to 40 browsers at a time
//   POST /purge          admin key: delete every row of one game (called when the game's data is deleted)
//   POST /extend         admin key: keep one game's rows longer (up to 14 days). The public cannot do this.
//   scheduled (hourly)   delete dead rows and game rows past their end time
//   scheduled (daily)    delete stale rows (failing for 30 days, or no success for a year)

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
  originMayUseScope,
  canonicalEndpoint,
  parseScope,
  readJsonBody,
  validateSubscriptionKeys,
  GENERIC,
} from './security.js';
import * as store from './store.js';

// Free plan allows 50 outside calls per request, so one /send page stays well below it.
const MAX_PAGE = 40;
const SUSPECT_PAGE_MIN = 5;
const TITLE_MAX = 80;
const BODY_MAX = 200;
const DAILY_CRON = '43 3 * * *'; // keep in step with wrangler.toml

function capsFromEnv(env) {
  return {
    maxTotal: intEnv(env.MAX_ROWS_TOTAL, store.DEFAULT_MAX_ROWS_TOTAL),
    maxScope: intEnv(env.MAX_ROWS_PER_SCOPE, store.DEFAULT_MAX_ROWS_PER_SCOPE),
    maxNewPerDay: intEnv(env.MAX_NEW_ROWS_PER_DAY, store.DEFAULT_MAX_NEW_ROWS_PER_DAY),
  };
}

async function sha256Hex(text) {
  return store.sha256Hex(text);
}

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

  const warned = new Set();
  function warnOnce(what) {
    if (warned.has(what)) return;
    warned.add(what);
    console.error(`push-worker: rate-limit binding missing: ${what}`); // names only, never data
  }

  // kind: 'public' | 'subscribe' | 'admin'. A missing binding is a deploy mistake.
  //  - subscribe: fail closed (503). Nobody can add rows until the limiter is there. (M1)
  //  - others: logged, and a small per-isolate limit is used, so withdrawal and the owner's send still work.
  async function rateLimit(request, env, kind) {
    const key = `${kind}:${networkKey(request.headers.get('CF-Connecting-IP'))}`;
    const binding = kind === 'admin' ? env.RATE_LIMIT_ADMIN : kind === 'subscribe' ? env.RATE_LIMIT_SUBSCRIBE : env.RATE_LIMIT_PUBLIC;
    if (binding && typeof binding.limit === 'function') {
      const { success } = await binding.limit({ key });
      if (!success) throw fail(429);
      return;
    }
    warnOnce(kind);
    if (kind === 'subscribe') throw fail(503);
    const limit = kind === 'admin' ? 5 : 20;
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
    if (path === '/subscribe') await rateLimit(request, env, 'subscribe'); // before the body is read
    const body = await readJsonBody(request, MAX_PUBLIC_BODY);

    if (path === '/subscribe') {
      assertOnlyKeys(body, ['subscription', 'scope', 'expires_at']);
      const { site, scopeId } = parseScope(body.scope);
      if (!originMayUseScope(origin, site)) throw fail(403);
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
      const r = await store.upsertSubscription(env.DB, { endpoint, p256dh, auth, site, scopeId, expiresAt }, now, capsFromEnv(env));
      if (r.full === 'endpoint') throw fail(400);
      if (r.full) throw fail(429); // table, scope or today's new-row cap is full
      return json(200, { ok: true }, cors); // same answer for new and repeat: idempotent
    }

    if (path === '/unsubscribe') {
      assertOnlyKeys(body, ['endpoint', 'scope']);
      if (typeof body.endpoint !== 'string' || body.endpoint.length > 1024) throw fail(400);
      const endpoint = canonicalEndpoint(body.endpoint);
      if (body.scope === undefined) {
        await store.deleteSubscription(env.DB, { endpoint, all: true });
      } else {
        const { site, scopeId } = parseScope(body.scope);
        await store.deleteSubscription(env.DB, { endpoint, site, scopeId });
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

    if (url.pathname === '/extend') {
      // The only way to keep a game's rows longer than 24 hours. Owner / admin only (M3).
      assertOnlyKeys(body, ['scope', 'expires_at']);
      const { site, scopeId } = parseScope(body.scope);
      if (site !== 'game') throw fail(400);
      if (!Number.isFinite(body.expires_at)) throw fail(400);
      const r = await store.extendGameScope(env.DB, scopeId, body.expires_at, nowFn());
      return json(200, { ok: true, changed: r.changed, expires_at: r.expiresAt });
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
    // Console is ONE shared scope: every console browser gets every console message (audit 2, M2). So a console
    // message may carry no game-specific link: the link is the console home page and nothing else. Keep the text
    // generic too ("your game is starting"), never a game name or a join link.
    if (site === 'console' && (targetUrl.pathname !== '/' || targetUrl.search !== '' || targetUrl.hash !== '' || targetUrl.username !== '')) throw fail(400);

    const limit = body.limit === undefined ? MAX_PAGE : body.limit;
    const afterId = body.after_id === undefined ? 0 : body.after_id;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw fail(400);
    if (!Number.isInteger(afterId) || afterId < 0) throw fail(400);
    const defaultTtl = site === 'home' ? 86400 : 3600;
    const ttl = body.ttl === undefined ? defaultTtl : body.ttl;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw fail(400);

    const scope = body.scope;
    let campaign = null;
    const rows = await store.selectPage(env.DB, { site, scopeId, afterId, limit }, now);
    const nextAfterId = rows.length === limit ? rows[rows.length - 1].id : null;
    if (site === 'home') {
      // The campaign remembers what it said and how far it got. A later page must be the same message and the exact
      // next page, and each page can be sent only once. The 2-a-week check and the log row are one statement.
      const contentHash = await sha256Hex(JSON.stringify([title, text, targetUrl.href]));
      if (afterId === 0) {
        if (rows.length === 0) return json(200, { ok: true, sent: 0, gone: 0, failed: 0, campaign: null, next_after_id: null });
        campaign = await store.startHomeCampaign(env.DB, { scope, kind, contentHash, nextAfterId }, now);
        if (campaign === null) throw fail(429);
      } else {
        if (!Number.isInteger(body.campaign)) throw fail(400);
        const ok = await store.claimCampaignPage(env.DB, { id: body.campaign, scope, contentHash, afterId, nextAfterId }, now);
        if (!ok) throw fail(400);
        campaign = body.campaign;
      }
    }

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
    const refusedIds = []; // 400 / 401 / 403: counted, and dropped after a few in a row. 5xx, 429, network: not counted.
    let failed = 0;
    results.forEach((r, i) => {
      if (r.status >= 200 && r.status < 300) okIds.push(rows[i].id);
      else if (r.status === 404 || r.status === 410) goneIds.push(rows[i].id);
      else {
        failed += 1;
        if (r.status === 400 || r.status === 401 || r.status === 403) refusedIds.push(rows[i].id);
      }
    });
    // L2: a whole page refused (5 or more people, every one 400 / 401 / 403) points at OUR setup (wrong VAPID pair,
    // wrong subject), not at 5 dead browsers. Do not count it against anyone, and say so in the answer.
    const suspectConfig = rows.length >= SUSPECT_PAGE_MIN && refusedIds.length === rows.length;
    await store.markResults(env.DB, { okIds, goneIds, refusedIds: suspectConfig ? [] : refusedIds }, now);

    return json(200, {
      ok: true,
      sent: okIds.length,
      gone: goneIds.length,
      failed,
      campaign,
      next_after_id: nextAfterId,
      ...(suspectConfig ? { suspect_config: true } : {}),
    });
  }

  // ---------- entry points ----------

  async function handleFetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/send' || path === '/purge' || path === '/extend') return await handleAdmin(request, env, url);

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
      const cors = origin && allowedOrigin(origin, env) && path !== '/send' && path !== '/purge' && path !== '/extend' ? corsHeaders(origin) : {};
      return errorResponse(err, cors);
    }
  }

  // Hourly: dead and expired rows. Daily (event.cron = DAILY_CRON): stale rows. Called with no cron name: both.
  async function scheduled(event, env) {
    try {
      const cron = event && event.cron;
      const daily = !cron || cron === DAILY_CRON;
      const hourly = !cron || cron !== DAILY_CRON;
      const out = {};
      if (hourly) Object.assign(out, await store.purge(env.DB, nowFn()));
      if (daily) Object.assign(out, await store.purgeStale(env.DB, nowFn()));
      console.log(`push-worker purge: ${Object.entries(out).map(([k, v]) => `${k}=${v}`).join(' ')}`); // counts only
      return out;
    } catch (err) {
      console.error('push-worker purge failed', err?.name || 'unknown');
      throw err;
    }
  }

  return { fetch: handleFetch, scheduled };
}

export default createWorker();
