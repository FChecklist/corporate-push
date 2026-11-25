// Test helpers: a D1 look-alike on node:sqlite (runs the real migration), fake browsers,
// a fake push service. Keys are made in memory for each run; none is ever printed or saved.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { b64uEncode } from '../src/webpush.js';
import { createWorker } from '../src/worker.js';

const { subtle } = webcrypto;

export const NOW = Date.UTC(2026, 10, 22, 8, 0, 0); // 22 Nov 2026 08:00 UTC
export const HOUR = 3600 * 1000;
export const GOOD_ORIGIN = 'https://home.corporatetambola.com';
export const GAME_ORIGIN = 'https://housie.corporatetambola.com';
export const ADMIN_KEY = 'test-admin-key-0123456789-0123456789-abcdef'; // test only

const migrations = ['0001_init.sql', '0002_hardening.sql', '0003_counters.sql'].map((f) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));

class Stmt {
  constructor(db, sql, args = [], log = null) {
    this.db = db;
    this.sql = sql;
    this.args = args;
    this.logTo = log;
  }
  bind(...args) {
    const bound = args.map((a) => (a === undefined ? null : a));
    return new Stmt(this.db, this.sql, bound, this.logTo);
  }
  async first() {
    this.logTo?.push({ sql: this.sql, args: this.args });
    return this.db.prepare(this.sql).get(...this.args) ?? null;
  }
  async all() {
    this.logTo?.push({ sql: this.sql, args: this.args });
    return { results: this.db.prepare(this.sql).all(...this.args) };
  }
  async run() {
    this.logTo?.push({ sql: this.sql, args: this.args });
    const r = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export function makeDb() {
  const raw = new DatabaseSync(':memory:');
  for (const m of migrations) raw.exec(m);
  return {
    raw,
    prepare(sql) {
      return new Stmt(raw, sql, [], this.log);
    },
    async batch(stmts) {
      raw.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
    rows: () => raw.prepare('SELECT * FROM push_subscription ORDER BY id').all(),
    counters: () => Object.fromEntries(raw.prepare('SELECT k, n FROM push_counter').all().map((r) => [r.k, r.n])),
    // Every statement the service runs, with its arguments, so a test can ask SQLite how each one would be run.
    log: [],
  };
}

export async function makeVapid() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const jwk = await subtle.exportKey('jwk', pair.privateKey);
  return { VAPID_PUBLIC: b64uEncode(pub), VAPID_PRIVATE: jwk.d, VAPID_SUBJECT: 'mailto:push-admin@example.com' };
}

// A fake browser: real P-256 keys, so the service can really encrypt for it.
let counter = 0;
export async function makeBrowser(host = 'fcm.googleapis.com') {
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = b64uEncode(new Uint8Array(await subtle.exportKey('raw', kp.publicKey)));
  const auth = b64uEncode(webcrypto.getRandomValues(new Uint8Array(16)));
  counter += 1;
  const endpoint = `https://${host}/fcm/send/example-token-${counter}-${b64uEncode(webcrypto.getRandomValues(new Uint8Array(12)))}`;
  return { endpoint, keys: { p256dh, auth }, privateKey: kp.privateKey, publicRaw: p256dh, authSecret: auth };
}

// A look-alike of the Cloudflare rate-limit binding: counts per key, never resets (tests are short).
export function makeLimiter(limit) {
  const counts = new Map();
  return {
    async limit({ key }) {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}

// By default the three rate-limit bindings exist with generous limits. Pass `RATE_LIMIT_SUBSCRIBE: undefined`
// (and so on) to test a deploy where a binding is missing.
export async function makeEnv(extra = {}) {
  return {
    DB: makeDb(),
    ...(await makeVapid()),
    PUSH_ADMIN_KEY: ADMIN_KEY,
    RATE_LIMIT_PUBLIC: makeLimiter(100000),
    RATE_LIMIT_SUBSCRIBE: makeLimiter(100000),
    RATE_LIMIT_ADMIN: makeLimiter(100000),
    ...extra,
  };
}

// Fake push service: records requests, answers with a status chosen per address.
export function makePushService(statusFor = () => 201) {
  const calls = [];
  const pushFetch = async (url, init) => {
    calls.push({ url, init });
    const status = typeof statusFor === 'function' ? statusFor(url) : statusFor;
    return new Response(null, { status });
  };
  return { calls, pushFetch };
}

export function makeApp({ now = NOW, statusFor } = {}) {
  const service = makePushService(statusFor);
  const state = { now };
  const worker = createWorker({ now: () => state.now, pushFetch: service.pushFetch });
  return { worker, service, state };
}

let ipCounter = 0;
export function call(app, env, method, path, { origin, body, headers = {}, ip, raw } = {}) {
  ipCounter += 1;
  const h = { 'CF-Connecting-IP': ip ?? `198.51.100.${(ipCounter % 250) + 1}`, ...headers };
  if (origin) h.Origin = origin;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) payload = JSON.stringify(body);
  if (payload !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  return app.worker.fetch(new Request(`https://push.example.com${path}`, { method, headers: h, body: payload }), env);
}

export const subscribeBody = (browser, scope, extra = {}) => ({
  subscription: { endpoint: browser.endpoint, keys: browser.keys },
  scope,
  ...extra,
});

export const adminHeaders = (key = ADMIN_KEY) => ({ Authorization: `Bearer ${key}` });

export const sendBody = (scope, extra = {}) => ({
  scope,
  kind: scope === 'home' ? 'announcement' : 'game_begins',
  title: 'Your game is starting',
  body: 'Tap to join now.',
  // console is one shared scope: its link is the console home page, never a game link
  url: scope === 'console' ? 'https://console.corporatetambola.com/' : 'https://housie.corporatetambola.com/g/abc',
  ...extra,
});

// Receiver side of RFC 8291, used to prove the service really encrypts what the browser can read.
export async function decryptForBrowser(browser, body) {
  const enc = new TextEncoder();
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const cipher = body.slice(21 + idlen);
  const uaPublic = new Uint8Array(await subtle.exportKey('raw', await publicOf(browser)));
  const asKey = await subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: asKey }, browser.privateKey, 256));
  const hk = async (ikm, s, info, len) =>
    new Uint8Array(
      await subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: s, info },
        await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']),
        len * 8,
      ),
    );
  const auth = Buffer.from(browser.authSecret, 'base64url');
  const keyInfo = Buffer.concat([enc.encode('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = await hk(ecdh, auth, keyInfo, 32);
  const cek = await hk(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hk(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const plain = new Uint8Array(
    await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), cipher),
  );
  const end = plain.lastIndexOf(2);
  return new TextDecoder().decode(plain.slice(0, end));
}

async function publicOf(browser) {
  return subtle.importKey('raw', Buffer.from(browser.publicRaw, 'base64url'), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}
