// Tests for the fixes from the two audits of 0.1.0. Each test fails on 0.1.0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GAME_ORIGIN, GOOD_ORIGIN, HOUR, NOW,
  adminHeaders, call, makeApp, makeBrowser, makeEnv, makeLimiter, sendBody, subscribeBody,
} from './helpers.js';
import { networkKey } from '../src/security.js';

const DAY = 24 * HOUR;
const CONSOLE_ORIGIN = 'https://console.corporatetambola.com';

async function seed(app, env, scope, n, origin = GAME_ORIGIN) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const b = await makeBrowser();
    out.push(b);
    const res = await call(app, env, 'POST', '/subscribe', { origin, body: subscribeBody(b, scope) });
    assert.equal(res.status, 200);
  }
  return out;
}
const send = (app, env, scope, extra) => call(app, env, 'POST', '/send', { body: sendBody(scope, extra), headers: adminHeaders() });
const sub = (app, env, scope, origin = GAME_ORIGIN, extra) => makeBrowser().then((b) => call(app, env, 'POST', '/subscribe', { origin, body: subscribeBody(b, scope, extra) }));

// ---------- H1: caps against a flood of fake sign-ups ----------

test('H1: total row cap: when full, a new sign-up gets 429 and writes nothing; an existing one can still refresh', async () => {
  const env = await makeEnv({ MAX_ROWS_TOTAL: '3' });
  const app = makeApp();
  const made = await seed(app, env, 'home', 3, GOOD_ORIGIN);
  const res = await sub(app, env, 'home', GOOD_ORIGIN);
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: 'Too many requests' });
  assert.equal(env.DB.rows().length, 3);
  const again = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(made[0], 'home') });
  assert.equal(again.status, 200, 'a known browser is not locked out');
});

test('H1: per-scope cap: a full game does not stop another game, and home is separate', async () => {
  const env = await makeEnv({ MAX_ROWS_PER_SCOPE: '2' });
  const app = makeApp();
  await seed(app, env, 'game:a', 2);
  assert.equal((await sub(app, env, 'game:a')).status, 429);
  assert.equal((await sub(app, env, 'game:b')).status, 200);
  assert.equal((await sub(app, env, 'home', GOOD_ORIGIN)).status, 200);
  assert.equal(env.DB.rows().filter((r) => r.scope_id === 'a').length, 2);
});

test('H1: new rows per day are capped; the cap frees up after 24 hours', async () => {
  const env = await makeEnv({ MAX_NEW_ROWS_PER_DAY: '4' });
  const app = makeApp();
  await seed(app, env, 'home', 4, GOOD_ORIGIN);
  assert.equal((await sub(app, env, 'home', GOOD_ORIGIN)).status, 429);
  app.state.now = NOW + DAY + 1000;
  assert.equal((await sub(app, env, 'home', GOOD_ORIGIN)).status, 200);
});

test('H1: a spoofed-origin flood with changing addresses is stopped by the caps (300 tries, never more than the cap)', async () => {
  const env = await makeEnv({ MAX_ROWS_PER_SCOPE: '50' });
  const app = makeApp();
  let refused = 0;
  for (let i = 0; i < 300; i++) if ((await sub(app, env, 'home', GOOD_ORIGIN)).status === 429) refused += 1;
  assert.equal(env.DB.rows().length, 50);
  assert.equal(refused, 250);
});

test('H1: the sign-up limit per network is separate and stricter, and only counts /subscribe', async () => {
  const env = await makeEnv({ RATE_LIMIT_SUBSCRIBE: makeLimiter(3) });
  const app = makeApp();
  const codes = [];
  for (let i = 0; i < 5; i++) {
    const b = await makeBrowser();
    codes.push((await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, ip: '203.0.113.77', body: subscribeBody(b, 'game:x') })).status);
  }
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  assert.equal((await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, ip: '203.0.113.78', body: subscribeBody(await makeBrowser(), 'game:x') })).status, 200, 'another network');
  // Stop must stay possible from the limited network.
  const un = await call(app, env, 'POST', '/unsubscribe', { origin: GAME_ORIGIN, ip: '203.0.113.77', body: { endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-0' } });
  assert.equal(un.status, 200);
});

test('H1: endpoint must be https on a known push service; oversize bodies are refused', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  for (const endpoint of ['http://fcm.googleapis.com/fcm/send/example-token-1', 'https://evil.example.com/fcm/send/example-token-1', 'https://fcm.googleapis.com.evil.example.com/x/example-token-1']) {
    const res = await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: { subscription: { endpoint, keys: b.keys }, scope: 'game:x' } });
    assert.equal(res.status, 400, endpoint);
  }
  const big = await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, raw: JSON.stringify({ pad: 'x'.repeat(5000) }) });
  assert.equal(big.status, 413);
  assert.equal(env.DB.rows().length, 0);
});

test('H1: a daily job deletes stale rows (failing for 30 days; no success for a year); healthy rows stay', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'home', 4, GOOD_ORIGIN);
  const raw = env.DB.raw;
  const ids = env.DB.rows().map((r) => r.id);
  raw.prepare('UPDATE push_subscription SET fail_count = 1, created_at = ? WHERE id = ?').run(NOW - 31 * DAY, ids[0]); // failing, 31 days
  raw.prepare('UPDATE push_subscription SET fail_count = 1, created_at = ? WHERE id = ?').run(NOW - 10 * DAY, ids[1]); // failing, only 10 days
  raw.prepare('UPDATE push_subscription SET created_at = ? WHERE id = ?').run(NOW - 400 * DAY, ids[2]); // no success for over a year
  raw.prepare('UPDATE push_subscription SET created_at = ?, last_ok_at = ? WHERE id = ?').run(NOW - 400 * DAY, NOW - 5 * DAY, ids[3]); // old but works
  const hourly = await app.worker.scheduled({ cron: '17 * * * *' }, env);
  assert.equal(env.DB.rows().length, 4, 'the hourly job does not touch stale rows');
  assert.equal(hourly.failing, undefined);
  const daily = await app.worker.scheduled({ cron: '43 3 * * *' }, env);
  assert.deepEqual([daily.failing, daily.old], [1, 1]);
  assert.deepEqual(env.DB.rows().map((r) => r.id), [ids[1], ids[3]]);
});

// ---------- M1: the limiter must not fail open ----------

test('M1: with no sign-up limiter bound, /subscribe answers 503 and writes nothing', async () => {
  const env = await makeEnv({ RATE_LIMIT_SUBSCRIBE: undefined });
  const app = makeApp();
  const res = await sub(app, env, 'game:abc');
  assert.equal(res.status, 503);
  assert.equal(env.DB.rows().length, 0);
});

test('M1: with no public / admin limiter, the worker logs it and uses a small limit (not the old 120 / 30)', async () => {
  const env = await makeEnv({ RATE_LIMIT_PUBLIC: undefined, RATE_LIMIT_ADMIN: undefined });
  const app = makeApp();
  const seen = [];
  const original = console.error;
  console.error = (...a) => seen.push(a.join(' '));
  try {
    const pub = [];
    for (let i = 0; i < 25; i++) pub.push((await call(app, env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN, ip: '203.0.113.5' })).status);
    assert.equal(pub.filter((c) => c === 200).length, 20, 'at most 20 a minute');
    assert.equal(pub[24], 429);
    const adm = [];
    for (let i = 0; i < 8; i++) adm.push((await call(app, env, 'POST', '/purge', { ip: '203.0.113.6', body: { scope: 'game:x' }, headers: adminHeaders() })).status);
    assert.equal(adm.filter((c) => c === 200).length, 5, 'at most 5 a minute');
  } finally {
    console.error = original;
  }
  assert.ok(seen.some((l) => /rate-limit binding missing: public/.test(l)), 'logged');
  assert.ok(seen.some((l) => /rate-limit binding missing: admin/.test(l)), 'logged');
});

test('M1: wrangler.toml declares all three limiter bindings the code reads', () => {
  const t = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').replace(/^\s*#.*$/gm, '');
  for (const name of ['RATE_LIMIT_PUBLIC', 'RATE_LIMIT_SUBSCRIBE', 'RATE_LIMIT_ADMIN']) assert.match(t, new RegExp(`name = "${name}"`), name);
  assert.match(t, /crons = \["17 \* \* \* \*", "43 3 \* \* \*"\]/);
});

// ---------- M2: dead rows are deleted ----------

test('M2: a row refused 3 times in a row (400 / 401 / 403) is dropped; a success in between resets the count', async () => {
  const env = await makeEnv();
  let status = 403;
  const app = makeApp({ statusFor: () => status });
  const [flaky] = await seed(app, env, 'console', 1, CONSOLE_ORIGIN);
  for (let i = 0; i < 2; i++) await send(app, env, 'console');
  assert.equal(env.DB.rows()[0].fail_count, 2);
  status = 201;
  await send(app, env, 'console');
  assert.equal(env.DB.rows()[0].fail_count, 0, 'success resets');
  assert.ok(env.DB.rows()[0].last_ok_at);
  status = 401;
  for (let i = 0; i < 3; i++) await send(app, env, 'console');
  assert.equal(env.DB.rows()[0].status, 'gone');
  assert.equal((await app.worker.scheduled({ cron: '17 * * * *' }, env)).gone, 1);
  assert.equal(env.DB.rows().length, 0);
  assert.ok(flaky);
});

test('L2: a whole page refused (5 or more) is a setup problem: nobody is counted, and the answer says so', async () => {
  const env = await makeEnv();
  const app = makeApp({ statusFor: () => 403 });
  await seed(app, env, 'console', 5, CONSOLE_ORIGIN);
  for (let i = 0; i < 4; i++) {
    const out = await (await send(app, env, 'console')).json();
    assert.equal(out.suspect_config, true);
    assert.equal(out.failed, 5);
  }
  await app.worker.scheduled({ cron: '17 * * * *' }, env);
  assert.equal(env.DB.rows().length, 5, 'nobody was deleted');
  assert.ok(env.DB.rows().every((r) => r.fail_count === 0 && r.status === 'active'));
});

test('L2: a page where only some are refused still counts the refused ones (they really are bad)', async () => {
  const env = await makeEnv();
  let bad = new Set();
  const app = makeApp({ statusFor: (url) => (bad.has(url) ? 400 : 201) });
  const people = await seed(app, env, 'console', 6, CONSOLE_ORIGIN);
  bad = new Set(people.slice(0, 2).map((b) => b.endpoint));
  for (let i = 0; i < 3; i++) {
    const out = await (await send(app, env, 'console')).json();
    assert.equal(out.suspect_config, undefined);
  }
  await app.worker.scheduled({ cron: '17 * * * *' }, env);
  assert.equal(env.DB.rows().length, 4);
});

test('M2: 5xx, 429 and network errors are NOT counted (a push-service outage must not delete people)', async () => {
  const env = await makeEnv();
  const app = makeApp({ statusFor: () => 503 });
  await seed(app, env, 'console', 2, CONSOLE_ORIGIN);
  for (let i = 0; i < 6; i++) await send(app, env, 'console');
  assert.deepEqual(env.DB.rows().map((r) => [r.status, r.fail_count]), [['active', 0], ['active', 0]]);
});

// ---------- M3: 24-hour rule for game rows ----------

test('M3: a public caller cannot keep a game row past 24 hours, not even by asking again', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:g', { expires_at: NOW + 365 * DAY }) });
  assert.equal(env.DB.rows()[0].expires_at, NOW + DAY);
  app.state.now = NOW + 20 * HOUR;
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:g', { expires_at: NOW + 365 * DAY }) });
  assert.equal(env.DB.rows()[0].expires_at, NOW + DAY, 'asking again does not extend');
  app.state.now = NOW + DAY + 1000;
  assert.equal((await app.worker.scheduled({ cron: '17 * * * *' }, env)).expired, 1);
  assert.equal(env.DB.rows().length, 0);
});

test('M3: only the admin route extends a game (up to 14 days), and it needs the key', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:long', 2);
  await seed(app, env, 'game:other', 1);
  const body = { scope: 'game:long', expires_at: NOW + 3 * DAY };
  assert.equal((await call(app, env, 'POST', '/extend', { body })).status, 401);
  assert.equal((await call(app, env, 'POST', '/extend', { origin: GAME_ORIGIN, body })).status, 401, 'a web page cannot call it');
  const ok = await call(app, env, 'POST', '/extend', { body, headers: adminHeaders() });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).changed, 2);
  const byId = Object.fromEntries(env.DB.rows().map((r) => [r.scope_id, r.expires_at]));
  assert.equal(byId.long, NOW + 3 * DAY);
  assert.equal(byId.other, NOW + DAY, 'other games untouched');
  await call(app, env, 'POST', '/extend', { body: { scope: 'game:long', expires_at: NOW + 99 * DAY }, headers: adminHeaders() });
  assert.equal(env.DB.rows().find((r) => r.scope_id === 'long').expires_at, NOW + 14 * DAY, 'never more than 14 days');
  assert.equal((await call(app, env, 'POST', '/extend', { body: { scope: 'home', expires_at: NOW + DAY }, headers: adminHeaders() })).status, 400);
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
});

// ---------- audit 1 M1: the home cap cannot be bypassed ----------

test('A1-M1: a next page must carry the same message and be the exact next page; a page cannot be re-sent', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'home', 85, GOOD_ORIGIN);
  const first = await (await send(app, env, 'home')).json();
  assert.equal(first.sent, 40);
  assert.equal((await send(app, env, 'home', { after_id: first.next_after_id, campaign: first.campaign, title: 'Spam 1' })).status, 400, 'different text');
  assert.equal((await send(app, env, 'home', { after_id: 5, campaign: first.campaign })).status, 400, 'wrong place');
  const second = await send(app, env, 'home', { after_id: first.next_after_id, campaign: first.campaign });
  assert.equal(second.status, 200);
  const s2 = await second.json();
  assert.equal((await send(app, env, 'home', { after_id: first.next_after_id, campaign: first.campaign })).status, 400, 'same page again');
  const third = await (await send(app, env, 'home', { after_id: s2.next_after_id, campaign: first.campaign })).json();
  assert.equal(third.sent, 5);
  assert.equal(third.next_after_id, null);
  assert.equal((await send(app, env, 'home', { after_id: s2.next_after_id, campaign: first.campaign })).status, 400, 'finished campaign');
  assert.equal(app.service.calls.length, 85, 'every browser got it exactly once');
});

test('A1-M1: the audit probe (3 more sends with a reused campaign number) is refused', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'home', 3, GOOD_ORIGIN);
  const a = await (await send(app, env, 'home')).json();
  await send(app, env, 'home', { title: 'Second' });
  assert.equal((await send(app, env, 'home', { title: 'Third' })).status, 429);
  for (let i = 0; i < 3; i++) assert.equal((await send(app, env, 'home', { after_id: 1, campaign: a.campaign, title: `Spam ${i}` })).status, 400);
  assert.equal(app.service.calls.length, 6, 'only the 2 real sends went out (3 browsers each)');
});

test('A1-L7: two home sends started at the same moment cannot both pass the cap, and a send with nobody to send to uses no slot', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const empty = await (await send(app, env, 'home')).json();
  assert.equal(empty.sent, 0);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM push_send_log').get().n, 0, 'no slot used');
  await seed(app, env, 'home', 2, GOOD_ORIGIN);
  const codes = (await Promise.all([1, 2, 3, 4].map((i) => send(app, env, 'home', { title: `T${i}` })))).map((r) => r.status);
  assert.equal(codes.filter((c) => c === 200).length, 2);
  assert.equal(codes.filter((c) => c === 429).length, 2);
});

// ---------- cheap lows ----------

test('A1-L5: the home page can only save "home", the console only "console"; game sites save games and "home" (Keep)', async () => {
  const env = await makeEnv();
  const app = makeApp();
  assert.equal((await sub(app, env, 'console', GAME_ORIGIN)).status, 403, 'a game site cannot make console rows');
  assert.equal((await sub(app, env, 'game:x', GOOD_ORIGIN)).status, 403);
  assert.equal((await sub(app, env, 'home', CONSOLE_ORIGIN)).status, 403);
  assert.equal((await sub(app, env, 'console', CONSOLE_ORIGIN)).status, 200);
  assert.equal((await sub(app, env, 'home', GOOD_ORIGIN)).status, 200);
  assert.equal((await sub(app, env, 'game:x', GAME_ORIGIN)).status, 200);
  assert.equal((await sub(app, env, 'home', GAME_ORIGIN)).status, 200, 'the Keep tap');
});

test('L4: IPv4 written the IPv6 way is limited as that IPv4 address, not as one shared bucket', () => {
  assert.equal(networkKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.notEqual(networkKey('::ffff:203.0.113.9'), networkKey('::ffff:203.0.113.10'));
});

test('L2: two sign-ups racing for the same row do not give a 500', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const codes = (await Promise.all([1, 2, 3].map(() => call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:r') })))).map((r) => r.status);
  assert.deepEqual(codes, [200, 200, 200]);
  assert.equal(env.DB.rows().length, 1);
});

test('migration 0002 adds only these columns (no personal one)', () => {
  const sql = readFileSync(new URL('../migrations/0002_hardening.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '');
  const added = [...sql.matchAll(/ADD COLUMN (\w+)/g)].map((m) => m[1]);
  assert.deepEqual(added, ['fail_count', 'content_hash', 'next_after_id', 'done']);
});
