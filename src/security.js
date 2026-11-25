import { b64uDecode } from './webpush.js';

// Origin allow-list, rate limit, body-size limit, admin key check, input checks.
// Error texts are deliberately generic: they never say which rule failed.

export const MAX_PUBLIC_BODY = 2048;
export const MAX_ADMIN_BODY = 4096;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const GENERIC = {
  400: 'Invalid request',
  401: 'Unauthorized',
  403: 'Not allowed',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Request too large',
  429: 'Too many requests',
  500: 'Something went wrong',
  503: 'Service not ready',
};

export function fail(status) {
  return new HttpError(status, GENERIC[status] || GENERIC[500]);
}

// ---------- Origin allow-list ----------

// Game and site hosts that may call this service. More hosts: ALLOWED_ORIGINS_EXTRA (wrangler var).
export const DEFAULT_ALLOWED_HOSTS = ['home', 'console', 'housie', 'luck', 'bingo'].map((s) => `${s}.corporatetambola.com`);

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function allowedOrigin(origin, env = {}) {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 200) return false;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.origin !== origin) return false; // no path, no default port, no upper case, no credentials
  const host = u.hostname;
  if (env.ALLOW_LOCALHOST === '1' && u.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) return true;
  if (u.protocol !== 'https:' || u.port !== '') return false; // standard port only
  if (DEFAULT_ALLOWED_HOSTS.includes(host)) return true;
  if (parseList(env.ALLOWED_ORIGINS_EXTRA).includes(host)) return true;
  if (host.endsWith('.pages.dev')) {
    // Previews: <project>.pages.dev or <hash-or-branch>.<project>.pages.dev, only for OUR projects.
    const labels = host.split('.');
    if (labels.length === 3 || labels.length === 4) {
      const project = labels[labels.length - 3];
      return parseList(env.PAGES_PROJECTS).includes(project);
    }
  }
  return false;
}

// A site's own page may only save for its own kind of scope (L5). The home page saves "home", the console page saves
// "console". Game sites save "game:<id>", and "home" for the "Keep notifying me about new games" tap.
export function originMayUseScope(origin, site) {
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (host === 'home.corporatetambola.com') return site === 'home';
  if (host === 'console.corporatetambola.com') return site === 'console';
  return site === 'game' || site === 'home';
}

export function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// ---------- Push endpoint allow-list (stops us being used to call arbitrary URLs) ----------

const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'web.push.apple.com'];

// One spelling per address. The URL parser drops tabs and line breaks and fixes the host case, so two spellings of
// the same address cannot count as two rows or dodge Stop (audit 2, I1).
export function canonicalEndpoint(endpoint) {
  try {
    return new URL(endpoint).href;
  } catch {
    return endpoint;
  }
}

export function allowedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 20 || endpoint.length > 1024) return false;
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username || u.password || u.hash) return false;
  const host = u.hostname;
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

// ---------- Rate limit per network ----------

// IPv4: the address. IPv6: the /64 (one home or office), so one device cannot rotate addresses.
export function networkKey(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  if (!ip.includes(':')) return ip;
  // IPv4 written the IPv6 way (::ffff:1.2.3.4): limit it as the IPv4 address, not as one shared bucket.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  let [head, tail] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// Conservative fallback, used ONLY for routes that may not fail closed (unsubscribe, public key, admin) when a
// Cloudflare rate-limit binding is missing. It is per isolate, so it is not a real limit: the worker logs when it is used,
// and uses small numbers. Subscribe never uses it (it answers 503). The key (a network address) lives only in memory.
export function createMemoryLimiter() {
  const buckets = new Map();
  return {
    hit(key, limit, windowMs, nowMs) {
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (nowMs - v.start >= windowMs) buckets.delete(k);
        if (buckets.size > 5000) buckets.clear();
      }
      const b = buckets.get(key);
      if (!b || nowMs - b.start >= windowMs) {
        buckets.set(key, { start: nowMs, count: 1 });
        return true;
      }
      b.count += 1;
      return b.count <= limit;
    },
  };
}

// ---------- Body size limit ----------

export async function readJsonBody(request, maxBytes) {
  const type = request.headers.get('Content-Type') || '';
  if (!/^application\/json(\s*;|$)/i.test(type)) throw fail(400);
  const declared = request.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw fail(413);
  if (!request.body) throw fail(400);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {}
      throw fail(413);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(all));
  } catch {
    throw fail(400);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail(400);
  return parsed;
}

// ---------- Admin key ----------

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export async function checkAdminKey(request, env) {
  const configured = env.PUSH_ADMIN_KEY;
  // Fail closed: no key, or a short key, means nobody gets in.
  if (typeof configured !== 'string' || configured.length < 32) return false;
  const header = request.headers.get('Authorization') || '';
  const m = /^Bearer (\S+)$/.exec(header);
  if (!m) return false;
  const [a, b] = await Promise.all([sha256(m[1]), sha256(configured)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------- Input checks ----------

export function assertOnlyKeys(obj, allowed) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw fail(400);
}

const GAME_ID = /^[A-Za-z0-9_-]{1,128}$/;

// "home" | "console" | "game:<id>"  ->  { site, scopeId }
export function parseScope(scope) {
  if (typeof scope !== 'string') throw fail(400);
  if (scope === 'home' || scope === 'console') return { site: scope, scopeId: null };
  if (scope.startsWith('game:') && GAME_ID.test(scope.slice(5))) return { site: 'game', scopeId: scope.slice(5) };
  throw fail(400);
}

export async function validateSubscriptionKeys(subscription) {
  const { endpoint, keys } = subscription;
  if (!allowedPushEndpoint(endpoint)) throw fail(400);
  if (keys === null || typeof keys !== 'object' || Array.isArray(keys)) throw fail(400);
  assertOnlyKeys(keys, ['p256dh', 'auth']);
  const { p256dh, auth } = keys;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') throw fail(400);
  let pub, sec;
  try {
    pub = b64uDecode(p256dh);
    sec = b64uDecode(auth);
  } catch {
    throw fail(400);
  }
  if (pub.length !== 65 || pub[0] !== 4 || sec.length !== 16) throw fail(400);
  try {
    // Throws if the point is not on the P-256 curve.
    await crypto.subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  } catch {
    throw fail(400);
  }
  return { endpoint: canonicalEndpoint(endpoint), p256dh, auth };
}
