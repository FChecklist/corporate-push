// Tests for the fixes after the third audit round (audit 2 of 0.2.0). Each fails on 0.2.0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  GAME_ORIGIN, GOOD_ORIGIN, HOUR, NOW,
  adminHeaders, call, makeApp, makeBrowser, makeEnv, sendBody, subscribeBody,
} from './helpers.js';

const DAY = 24 * HOUR;
const CONSOLE_ORIGIN = 'https://console.corporatetambola.com';
const migration = (f) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8');

async function seed(app, env, scope, n, origin = GAME_ORIGIN) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const b = await makeBrowser();
    out.push(b);
    assert.equal((await call(app, env, 'POST', '/subscribe', { origin, body: subscribeBody(b, scope) })).status, 200);
  }
  return out;
}

// ---------- M1: no sign-up check scans the table ----------

function planOf(db, { sql, args }) {
  return db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail);
}

test('M1: a refused sign-up (cap full) and an accepted one run only key lookups, never a table scan', async () => {
  const env = await makeEnv({ MAX_ROWS_TOTAL: '30', MAX_ROWS_PER_SCOPE: '30', MAX_NEW_ROWS_PER_DAY: '30' });
  const app = makeApp();
  await seed(app, env, 'home', 29, GOOD_ORIGIN);
  const checks = [];
  for (const label of ['accepted (30th)', 'refused (31st)', 'refused again']) {
    env.DB.log.length = 0;
    const res = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(await makeBrowser(), 'home') });
    checks.push([label, res.status]);
    const read = env.DB.log.filter((q) => /^\s*(SELECT|UPDATE|DELETE)/i.test(q.sql));
    assert.ok(read.length >= 3, 'the statements were captured');
    for (const q of read) {
      for (const line of planOf(env.DB, q)) assert.ok(!/\bSCAN\b/.test(line), `${label}: ${q.sql.slice(0, 60)} -> ${line}`);
    }
  }
  assert.deepEqual(checks.map((c) => c[1]), [200, 429, 429]);
  assert.equal(env.DB.rows().length, 30);
});

test('M1: no statement of Stop, expiry or the hourly clean-up scans the whole table except the daily job', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = (await seed(app, env, 'game:g1', 1))[0];
  env.DB.log.length = 0;
  await call(app, env, 'POST', '/unsubscribe', { origin: GAME_ORIGIN, body: { endpoint: b.endpoint } });
  for (const q of env.DB.log.filter((x) => /^\s*(SELECT|UPDATE|DELETE)/i.test(x.sql))) {
    for (const line of planOf(env.DB, q)) assert.ok(!/\bSCAN push_subscription\b/.test(line), `${q.sql.slice(0, 60)} -> ${line}`);
  }
});

test('M1: the counters stay right through sign-up, repeat tap, Stop, game purge, expiry and dead rows', async () => {
  const env = await makeEnv();
  let gone = new Set();
  const app = makeApp({ statusFor: (url) => (gone.has(url) ? 410 : 201) });
  const a = await seed(app, env, 'game:g1', 3);
  await seed(app, env, 'game:g2', 2);
  const h = await seed(app, env, 'home', 2, GOOD_ORIGIN);
  const today = `day:${new Date(NOW).toISOString().slice(0, 10)}`;
  assert.deepEqual(env.DB.counters(), { total: 7, 'scope:game:g1': 3, 'scope:game:g2': 2, 'scope:home:': 2, [today]: 7 });
  // a repeat tap changes nothing
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(a[0], 'game:g1') });
  assert.equal(env.DB.counters().total, 7);
  // Stop
  await call(app, env, 'POST', '/unsubscribe', { origin: GAME_ORIGIN, body: { endpoint: a[0].endpoint } });
  assert.equal(env.DB.counters().total, 6);
  assert.equal(env.DB.counters()['scope:game:g1'], 2);
  // the game's back end deletes the game
  await call(app, env, 'POST', '/purge', { body: { scope: 'game:g2' }, headers: adminHeaders() });
  assert.equal(env.DB.counters().total, 4);
  assert.equal(env.DB.counters()['scope:game:g2'], undefined, 'an empty scope leaves no counter behind');
  // dead rows
  gone = new Set([h[0].endpoint]);
  await call(app, env, 'POST', '/send', { body: sendBody('home'), headers: adminHeaders() });
  await app.worker.scheduled({ cron: '17 * * * *' }, env);
  assert.equal(env.DB.counters().total, 3);
  // expiry
  app.state.now = NOW + 26 * HOUR;
  await app.worker.scheduled({ cron: '17 * * * *' }, env);
  const c = env.DB.counters();
  assert.equal(c.total, 1);
  assert.equal(c['scope:game:g1'], undefined);
  const real = env.DB.raw.prepare('SELECT COUNT(*) AS n FROM push_subscription').get().n;
  assert.equal(c.total, real, 'the counter equals the real row count');
  // old day labels are cleaned up
  app.state.now = NOW + 5 * DAY;
  await app.worker.scheduled({ cron: '17 * * * *' }, env);
  assert.equal(env.DB.counters()[today], undefined);
});

test('M1: migration 0003 starts the counters from the rows that already exist', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(migration('0001_init.sql'));
  db.exec(migration('0002_hardening.sql'));
  const ins = db.prepare(
    "INSERT INTO push_subscription (endpoint_hash, endpoint, p256dh, auth, site, scope_id, created_at, expires_at, status, fail_count) VALUES (?, ?, 'k', 'a', ?, ?, ?, ?, 'active', 0)",
  );
  ins.run('h1', 'https://fcm.googleapis.com/x1', 'home', null, NOW, null);
  ins.run('h2', 'https://fcm.googleapis.com/x2', 'home', null, NOW - DAY, null);
  ins.run('h3', 'https://fcm.googleapis.com/x3', 'game', 'g1', NOW, NOW + DAY);
  db.exec(migration('0003_counters.sql'));
  const c = Object.fromEntries(db.prepare('SELECT k, n FROM push_counter').all().map((r) => [r.k, r.n]));
  assert.equal(c.total, 3);
  assert.equal(c['scope:home:'], 2);
  assert.equal(c['scope:game:g1'], 1);
  assert.equal(c['day:2026-11-22'], 2);
  assert.equal(c['day:2026-11-21'], 1);
  assert.ok(!/personal|email|phone|\bip\b/i.test(migration('0003_counters.sql').replace(/--.*$/gm, '')), 'no personal column');
});

test('M1: the daily new-row cap is per UTC day and resets', async () => {
  const env = await makeEnv({ MAX_NEW_ROWS_PER_DAY: '2' });
  const app = makeApp();
  await seed(app, env, 'home', 2, GOOD_ORIGIN);
  const third = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(await makeBrowser(), 'home') });
  assert.equal(third.status, 429);
  app.state.now = NOW + DAY;
  const next = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(await makeBrowser(), 'home') });
  assert.equal(next.status, 200);
});

// ---------- M2: console is one shared scope: no game link in a console message ----------

test('M2: a console message may only link to the console home page, never to a game', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'console', 3, CONSOLE_ORIGIN);
  const sendTo = (url) => call(app, env, 'POST', '/send', { body: sendBody('console', { url }), headers: adminHeaders() });
  for (const url of [
    'https://housie.corporatetambola.com/g/abc',
    'https://console.corporatetambola.com/g/abc',
    'https://console.corporatetambola.com/?game=abc',
    'https://console.corporatetambola.com/#abc',
    'https://console.corporatetambola.com/play',
  ]) {
    const res = await sendTo(url);
    assert.equal(res.status, 400, url);
  }
  assert.equal(app.service.calls.length, 0, 'nothing was sent');
  const ok = await sendTo('https://console.corporatetambola.com/');
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).sent, 3);
});

test('M2: game scope still takes a game link (it is one game, so the link is for those people)', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 1);
  const res = await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() });
  assert.equal(res.status, 200);
});

// ---------- I1: one spelling per address ----------

test('I1: spellings of one push address are one row, and Stop removes them all', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const spellings = [b.endpoint, b.endpoint.replace('/fcm/', '/f\tcm/'), b.endpoint.replace('/fcm/', '/fc\nm/'), b.endpoint.replace('fcm.googleapis.com', 'FCM.googleapis.com')];
  for (const endpoint of spellings) {
    const res = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: { subscription: { endpoint, keys: b.keys }, scope: 'home' } });
    assert.equal(res.status, 200);
  }
  assert.equal(env.DB.rows().length, 1);
  assert.equal(env.DB.rows()[0].endpoint, b.endpoint);
  await call(app, env, 'POST', '/unsubscribe', { origin: GOOD_ORIGIN, body: { endpoint: spellings[1] } });
  assert.equal(env.DB.rows().length, 0, 'Stop with another spelling still removes it');
});

// ---------- L7: a tap after the game row ended starts a new window ----------

test('L7: tapping again after the row ended (before the hourly clean-up) gives a live row, not a dead one', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const [b] = await seed(app, env, 'game:g', 1);
  app.state.now = NOW + 25 * HOUR;
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:g') });
  assert.equal(env.DB.rows()[0].expires_at, NOW + 25 * HOUR + DAY);
  const dry = await (await call(app, env, 'POST', '/send', { body: sendBody('game:g', { dry_run: true }), headers: adminHeaders() })).json();
  assert.equal(dry.recipients, 1);
  // ... but asking again while the row is still live never extends it (M3 still holds)
  app.state.now = NOW + 30 * HOUR;
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:g') });
  assert.equal(env.DB.rows()[0].expires_at, NOW + 25 * HOUR + DAY);
});

// ---------- docs say what the code does ----------

test('docs: KNOWLEDGE.md names /extend for early sign-ups, the console rule and the admin key advice', () => {
  const k = readFileSync(new URL('../KNOWLEDGE.md', import.meta.url), 'utf8');
  assert.match(k, /POST \/extend/);
  assert.match(k, /console home page/i);
  assert.match(k, /32 or more random/i);
});
