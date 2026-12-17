import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_KEY, GAME_ORIGIN, GOOD_ORIGIN, HOUR, NOW,
  adminHeaders, call, decryptForBrowser, makeApp, makeBrowser, makeEnv, makeLimiter, sendBody, subscribeBody,
} from './helpers.js';

const ALLOWED_COLUMNS = ['id', 'endpoint_hash', 'endpoint', 'p256dh', 'auth', 'site', 'scope_id', 'created_at', 'last_ok_at', 'expires_at', 'status', 'fail_count'];

// ---------- subscribe ----------

test('subscribe stores only the allowed columns, and no personal column exists', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const res = await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:abc123') });
  assert.equal(res.status, 200);
  const cols = env.DB.raw.prepare('PRAGMA table_info(push_subscription)').all().map((c) => c.name);
  assert.deepEqual(cols, ALLOWED_COLUMNS, 'table has exactly the agreed columns');
  const rows = env.DB.rows();
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.deepEqual(Object.keys(r), ALLOWED_COLUMNS);
  assert.equal(r.endpoint, b.endpoint);
  assert.equal(r.p256dh, b.keys.p256dh);
  assert.equal(r.auth, b.keys.auth);
  assert.equal(r.site, 'game');
  assert.equal(r.scope_id, 'abc123');
  assert.equal(r.created_at, NOW);
  assert.equal(r.last_ok_at, null);
  assert.equal(r.status, 'active');
  assert.equal(r.fail_count, 0);
  assert.equal(r.expires_at, NOW + 24 * HOUR, 'game rows default to 24 hours');
  // Nothing from the request (IP, origin, user agent) is in the stored row.
  const stored = JSON.stringify(r);
  assert.ok(!stored.includes('198.51.100'), 'no IP stored');
  assert.ok(!stored.includes('corporatetambola'), 'no origin stored');
});

test('home and console rows have no game id and never expire', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const a = await makeBrowser();
  const c = await makeBrowser();
  await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(a, 'home') });
  await call(app, env, 'POST', '/subscribe', { origin: 'https://console.corporatetambola.com', body: subscribeBody(c, 'console') });
  const [home, con] = env.DB.rows();
  assert.deepEqual([home.site, home.scope_id, home.expires_at], ['home', null, null]);
  assert.deepEqual([con.site, con.scope_id, con.expires_at], ['console', null, null]);
});

test('duplicate subscribe is idempotent (same answer, one row, created_at kept)', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const first = await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:g1') });
  app.state.now = NOW + HOUR;
  const second = await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:g1') });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), await second.json());
  const rows = env.DB.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].created_at, NOW);
});

test('one browser can follow two scopes; each is its own row', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:one') });
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:two') });
  assert.equal(env.DB.rows().length, 2);
});

test('game expiry: a page may ask for an EARLIER end, never later than 24 hours (M3)', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const make = async (id, expires_at) => {
    await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(await makeBrowser(), `game:${id}`, { expires_at }) });
  };
  await make('soon', NOW + 5 * HOUR);
  await make('far', NOW + 400 * 24 * HOUR);
  await make('threedays', NOW + 3 * 24 * HOUR);
  await make('past', NOW - HOUR);
  const byId = Object.fromEntries(env.DB.rows().map((r) => [r.scope_id, r.expires_at]));
  assert.equal(byId.soon, NOW + 5 * HOUR);
  assert.equal(byId.far, NOW + 24 * HOUR, 'a year ahead is cut to 24 hours');
  assert.equal(byId.threedays, NOW + 24 * HOUR);
  assert.equal(byId.past, NOW + HOUR, 'never less than 1 hour');
});

test('no personal field is accepted (name, e-mail, phone, IP, cookie id), at any level', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const personal = [
    { name: 'Asha Rao' }, { email: 'asha@example.com' }, { phone: '+910000000000' },
    { ip: '203.0.113.9' }, { cookie_id: 'abc' }, { user_id: 'u1' }, { userAgent: 'x' },
  ];
  for (const extra of personal) {
    const top = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(b, 'home', extra) });
    assert.equal(top.status, 400, `top-level ${Object.keys(extra)[0]}`);
    const nested = await call(app, env, 'POST', '/subscribe', {
      origin: GOOD_ORIGIN,
      body: { subscription: { endpoint: b.endpoint, keys: b.keys, ...extra }, scope: 'home' },
    });
    assert.equal(nested.status, 400, `in subscription ${Object.keys(extra)[0]}`);
    const inKeys = await call(app, env, 'POST', '/subscribe', {
      origin: GOOD_ORIGIN,
      body: { subscription: { endpoint: b.endpoint, keys: { ...b.keys, ...extra } }, scope: 'home' },
    });
    assert.equal(inKeys.status, 400, `in keys ${Object.keys(extra)[0]}`);
  }
  const un = await call(app, env, 'POST', '/unsubscribe', { origin: GOOD_ORIGIN, body: { endpoint: b.endpoint, email: 'a@example.com' } });
  assert.equal(un.status, 400);
  assert.equal(env.DB.rows().length, 0, 'nothing was stored');
});

test('bad input is refused with a generic message', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const bad = [
    subscribeBody(b, 'everyone'),
    subscribeBody(b, 'game:'),
    subscribeBody(b, 'game:../etc'),
    subscribeBody(b, 'home', { expires_at: NOW + HOUR }),
    { ...subscribeBody(b, 'home'), subscription: { endpoint: 'https://evil.example.com/hook-hook-hook', keys: b.keys } }, // not a push service
    { ...subscribeBody(b, 'home'), subscription: { endpoint: 'http://fcm.googleapis.com/fcm/send/abcdefghijk', keys: b.keys } }, // not https
    { ...subscribeBody(b, 'home'), subscription: { endpoint: 'https://fcm.googleapis.com.evil.example.com/fcm/send/abc', keys: b.keys } },
    { ...subscribeBody(b, 'home'), subscription: { endpoint: b.endpoint, keys: { p256dh: 'AAAA', auth: b.keys.auth } } },
    { ...subscribeBody(b, 'home'), subscription: { endpoint: b.endpoint, keys: { p256dh: b.keys.p256dh, auth: 'AAAA' } } },
    { scope: 'home' },
    {},
  ];
  for (const body of bad) {
    const res = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(await res.json(), { error: 'Invalid request' });
  }
  const notJson = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, raw: 'nope', headers: { 'Content-Type': 'application/json' } });
  assert.equal(notJson.status, 400);
  const wrongType = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, raw: '{}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(wrongType.status, 400);
  assert.equal(env.DB.rows().length, 0);
});

test('one push address cannot fill the table with scopes', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  let last;
  for (let i = 0; i < 12; i++) last = await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, `game:g${i}`) });
  assert.equal(env.DB.rows().length, 10);
  assert.equal(last.status, 400);
});

// ---------- unsubscribe ----------

test('unsubscribe deletes the row; unknown address gets the same answer', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(b, 'home') });
  assert.equal(env.DB.rows().length, 1);
  const res = await call(app, env, 'POST', '/unsubscribe', { origin: GOOD_ORIGIN, body: { endpoint: b.endpoint, scope: 'home' } });
  assert.equal(res.status, 200);
  assert.equal(env.DB.rows().length, 0);
  const again = await call(app, env, 'POST', '/unsubscribe', { origin: GOOD_ORIGIN, body: { endpoint: b.endpoint, scope: 'home' } });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), await res.json());
});

test('unsubscribe without a scope removes every row of that browser address (Stop notifications)', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const other = await makeBrowser();
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'game:one') });
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(b, 'home') });
  await call(app, env, 'POST', '/subscribe', { origin: GAME_ORIGIN, body: subscribeBody(other, 'game:one') });
  await call(app, env, 'POST', '/unsubscribe', { origin: GAME_ORIGIN, body: { endpoint: b.endpoint } });
  const left = env.DB.rows();
  assert.equal(left.length, 1);
  assert.equal(left[0].endpoint, other.endpoint);
});

// ---------- origin, size, rate ----------

test('forbidden origin is rejected on every public route, and no row is written', async () => {
  const env = await makeEnv({ PAGES_PROJECTS: 'corp-home' });
  const app = makeApp();
  const b = await makeBrowser();
  const forbidden = [
    undefined, 'null', 'https://evil.example.com', 'http://home.corporatetambola.com',
    'https://home.corporatetambola.com.evil.example.com', 'https://corporatetambola.com.evil.io',
    'https://other.corporatetambola.com', 'https://home.corporatetambola.com/', 'https://home.corporatetambola.com:8443',
    'https://evil.pages.dev', 'https://abc.other-project.pages.dev', 'https://a.b.c.corp-home.pages.dev',
  ];
  for (const origin of forbidden) {
    const s = await call(app, env, 'POST', '/subscribe', { origin, body: subscribeBody(b, 'home') });
    assert.equal(s.status, 403, `subscribe from ${origin}`);
    assert.deepEqual(await s.json(), { error: 'Not allowed' });
    assert.equal(s.headers.get('access-control-allow-origin'), null);
    const u = await call(app, env, 'POST', '/unsubscribe', { origin, body: { endpoint: b.endpoint } });
    assert.equal(u.status, 403);
    if (origin) {
      const k = await call(app, env, 'GET', '/vapid-public', { origin });
      assert.equal(k.status, 403, `vapid-public from ${origin}`);
      const p = await call(app, env, 'OPTIONS', '/subscribe', { origin });
      assert.equal(p.status, 403);
    }
  }
  assert.equal(env.DB.rows().length, 0);
});

test('allowed origins: company game sites and our own pages.dev previews; CORS is exact, no cookies', async () => {
  const env = await makeEnv({ PAGES_PROJECTS: 'corp-home, corp-console', ALLOWED_ORIGINS_EXTRA: 'tambola2.corporatetambola.com' });
  const app = makeApp();
  const ok = [
    'https://home.corporatetambola.com', 'https://console.corporatetambola.com', 'https://housie.corporatetambola.com',
    'https://luck.corporatetambola.com', 'https://bingo.corporatetambola.com', 'https://tambola2.corporatetambola.com',
    'https://corp-home.pages.dev', 'https://1a2b3c4d.corp-home.pages.dev', 'https://feature-x.corp-console.pages.dev',
  ];
  for (const origin of ok) {
    const res = await call(app, env, 'GET', '/vapid-public', { origin });
    assert.equal(res.status, 200, origin);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
    assert.equal(res.headers.get('vary'), 'Origin');
  }
  const pre = await call(app, env, 'OPTIONS', '/subscribe', { origin: GOOD_ORIGIN });
  assert.equal(pre.status, 204);
});

test('pages.dev previews are closed until the project names are set', async () => {
  const env = await makeEnv();
  const res = await call(makeApp(), env, 'GET', '/vapid-public', { origin: 'https://corp-home.pages.dev' });
  assert.equal(res.status, 403);
});

test('/vapid-public returns the public key only', async () => {
  const env = await makeEnv();
  const res = await call(makeApp(), env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN });
  assert.deepEqual(await res.json(), { key: env.VAPID_PUBLIC });
  const noOrigin = await call(makeApp(), env, 'GET', '/vapid-public');
  assert.equal(noOrigin.status, 200);
  const text = await (await call(makeApp(), env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN })).text();
  assert.ok(!text.includes(env.VAPID_PRIVATE) && !text.includes(env.PUSH_ADMIN_KEY));
});

test('body size limit: too big is refused, with and without a Content-Length', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const big = JSON.stringify({ scope: 'home', pad: 'x'.repeat(5000) });
  const declared = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, raw: big });
  assert.equal(declared.status, 413);
  assert.deepEqual(await declared.json(), { error: 'Request too large' });
  const lying = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, raw: big, headers: { 'Content-Length': '10' } }).catch(() => ({ status: 413 }));
  assert.ok([400, 413].includes(lying.status));
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"a":"')); c.enqueue(new Uint8Array(3000).fill(120)); c.close(); } });
  const req = new Request('https://push.example.com/subscribe', {
    method: 'POST', headers: { Origin: GOOD_ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.7' }, body: stream, duplex: 'half',
  });
  const res = await app.worker.fetch(req, env);
  assert.equal(res.status, 413);
});

test('rate limit per network: too many calls from one network get 429, another network is fine', async () => {
  const env = await makeEnv({ RATE_LIMIT_PUBLIC: makeLimiter(5) });
  const app = makeApp();
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await call(app, env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN, ip: '203.0.113.50' })).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
  const other = await call(app, env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN, ip: '203.0.113.51' });
  assert.equal(other.status, 200);
});

test('rate limit uses the Cloudflare binding when present', async () => {
  let seenKey;
  const env = await makeEnv({ RATE_LIMIT_PUBLIC: { limit: async ({ key }) => { seenKey = key; return { success: false }; } } });
  const res = await call(makeApp(), env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN, ip: '203.0.113.9' });
  assert.equal(res.status, 429);
  assert.equal(seenKey, 'public:203.0.113.9');
});

test('IPv6 callers are limited per /64, not per address', async () => {
  const env = await makeEnv({ RATE_LIMIT_PUBLIC: makeLimiter(2) });
  const app = makeApp();
  const codes = [];
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::ffff']) {
    codes.push((await call(app, env, 'GET', '/vapid-public', { origin: GOOD_ORIGIN, ip })).status);
  }
  assert.deepEqual(codes, [200, 200, 429]);
});

test('errors never reveal the reason, the address, the key or the stack', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const b = await makeBrowser();
  const res = await call(app, env, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(b, 'nonsense') });
  const text = await res.text();
  assert.equal(text, '{"error":"Invalid request"}');
  const notFound = await call(app, env, 'GET', '/admin', { origin: GOOD_ORIGIN });
  assert.equal(notFound.status, 404);
  assert.equal(await notFound.text(), '{"error":"Not found"}');
  const wrongMethod = await call(app, env, 'GET', '/subscribe', { origin: GOOD_ORIGIN });
  assert.equal(wrongMethod.status, 405);
  const broken = { ...env, DB: { prepare() { throw new Error(`secret detail ${b.endpoint}`); } } };
  const boom = await call(app, broken, 'POST', '/subscribe', { origin: GOOD_ORIGIN, body: subscribeBody(b, 'home') });
  assert.equal(boom.status, 500);
  const boomText = await boom.text();
  assert.equal(boomText, '{"error":"Something went wrong"}');
});

// ---------- send ----------

async function seed(app, env, scope, n, origin = GAME_ORIGIN) {
  const browsers = [];
  for (let i = 0; i < n; i++) {
    const b = await makeBrowser();
    browsers.push(b);
    const res = await call(app, env, 'POST', '/subscribe', { origin, body: subscribeBody(b, scope) });
    assert.equal(res.status, 200);
  }
  return browsers;
}

test('/send needs the admin key', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 2);
  const cases = [
    {}, // no header
    { headers: { Authorization: 'Bearer wrong-key-wrong-key-wrong-key-wrong-key' } },
    { headers: { Authorization: ADMIN_KEY } }, // no Bearer word
    { headers: { Authorization: `Basic ${ADMIN_KEY}` } },
    { headers: { Authorization: 'Bearer ' } },
  ];
  for (const c of cases) {
    const res = await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), ...c });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  }
  assert.equal(app.service.calls.length, 0, 'nothing was sent');
  const ok = await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() });
  assert.equal(ok.status, 200);
});

test('/send fails closed when the admin key secret is missing or short', async () => {
  const app = makeApp();
  for (const PUSH_ADMIN_KEY of [undefined, '', 'short']) {
    const env = await makeEnv({ PUSH_ADMIN_KEY });
    const res = await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: { Authorization: `Bearer ${PUSH_ADMIN_KEY ?? ''}` } });
    assert.equal(res.status, 401);
  }
});

test('/send sends an encrypted, VAPID-signed message to the right scope only', async () => {
  const env = await makeEnv();
  const app = makeApp();
  const inGame = await seed(app, env, 'game:abc', 3);
  const otherGame = await seed(app, env, 'game:zzz', 2);
  const home = await seed(app, env, 'home', 2, GOOD_ORIGIN);
  const res = await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() });
  const out = await res.json();
  assert.deepEqual([out.sent, out.gone, out.failed, out.next_after_id], [3, 0, 0, null]);
  const urls = app.service.calls.map((c) => c.url).sort();
  assert.deepEqual(urls, inGame.map((b) => b.endpoint).sort());
  assert.ok(![...otherGame, ...home].some((b) => urls.includes(b.endpoint)));
  const first = app.service.calls[0];
  assert.match(first.init.headers.Authorization, /^vapid t=.+, k=.+$/);
  assert.equal(first.init.headers['Content-Encoding'], 'aes128gcm');
  const target = inGame.find((b) => b.endpoint === first.url);
  const message = JSON.parse(await decryptForBrowser(target, first.init.body));
  assert.deepEqual(message, { title: 'Your game is starting', body: 'Tap to join now.', url: 'https://housie.corporatetambola.com/g/abc', tag: 'game:abc' });
  assert.ok(env.DB.rows().filter((r) => r.scope_id === 'abc').every((r) => r.last_ok_at === NOW));
  assert.ok(env.DB.rows().filter((r) => r.scope_id === 'zzz').every((r) => r.last_ok_at === null));
});

test('/send checks its input: kind rules, link on our sites only, sizes', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 1);
  const bad = [
    sendBody('game:abc', { kind: 'announcement' }), // no marketing from game scope
    sendBody('console', { kind: 'announcement' }), // none from console either
    sendBody('home', { kind: 'game_begins' }),
    sendBody('game:abc', { url: 'https://evil.example.com/x' }),
    sendBody('game:abc', { url: 'javascript:alert(1)' }),
    sendBody('game:abc', { title: '' }),
    sendBody('game:abc', { title: 'x'.repeat(81) }),
    sendBody('game:abc', { body: 'x'.repeat(201) }),
    sendBody('game:abc', { limit: 41 }),
    sendBody('game:abc', { ttl: 5 }),
    sendBody('game:abc', { email: 'a@example.com' }),
    sendBody('everyone'),
  ];
  for (const body of bad) {
    const res = await call(app, env, 'POST', '/send', { body, headers: adminHeaders() });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(app.service.calls.length, 0);
});

test('/send in pages: 40 at a time, with a next-page pointer', async () => {
  const env = await makeEnv({ RATE_LIMIT_PUBLIC_PER_MIN: '1000' });
  const app = makeApp();
  await seed(app, env, 'game:big', 45);
  const p1 = await (await call(app, env, 'POST', '/send', { body: sendBody('game:big'), headers: adminHeaders() })).json();
  assert.equal(p1.sent, 40);
  assert.ok(p1.next_after_id > 0);
  const p2 = await (await call(app, env, 'POST', '/send', { body: sendBody('game:big', { after_id: p1.next_after_id }), headers: adminHeaders() })).json();
  assert.equal(p2.sent, 5);
  assert.equal(p2.next_after_id, null);
  assert.equal(new Set(app.service.calls.map((c) => c.url)).size, 45, 'nobody got it twice');
});

test('/send dry_run only counts', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 3);
  const res = await (await call(app, env, 'POST', '/send', { body: sendBody('game:abc', { dry_run: true }), headers: adminHeaders() })).json();
  assert.equal(res.recipients, 3);
  assert.equal(app.service.calls.length, 0);
});

test('home announcements: at most 2 a week; next page of a started send is allowed', async () => {
  const env = await makeEnv({ RATE_LIMIT_PUBLIC_PER_MIN: '1000' });
  const app = makeApp();
  await seed(app, env, 'home', 41, GOOD_ORIGIN);
  const send = (extra) => call(app, env, 'POST', '/send', { body: sendBody('home', extra), headers: adminHeaders() });
  const first = await (await send({})).json();
  assert.equal(first.sent, 40);
  const second = await (await send({ after_id: first.next_after_id, campaign: first.campaign })).json();
  assert.equal(second.sent, 1, 'page 2 of the same send');
  assert.equal((await send({ after_id: 5, campaign: 9999 })).status, 400, 'cannot fake a continuation');
  assert.equal((await send({})).status, 200, 'second announcement this week');
  assert.equal((await send({})).status, 429, 'third is refused');
  app.state.now = NOW + 8 * 24 * HOUR;
  assert.equal((await send({})).status, 200, 'a week later it works again');
});

test('game and console sends have no weekly cap', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 1);
  for (let i = 0; i < 4; i++) assert.equal((await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() })).status, 200);
});

test('/send refuses to run without a proper VAPID setup (nothing is sent)', async () => {
  const app = makeApp();
  for (const broken of [{ VAPID_SUBJECT: 'not-a-subject' }, { VAPID_PRIVATE: undefined }, { VAPID_PUBLIC: undefined }]) {
    const env = await makeEnv(broken);
    await seed(app, env, 'game:abc', 1);
    const res = await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() });
    assert.equal(res.status, 500);
  }
  assert.equal(app.service.calls.length, 0);
});

// ---------- 404 / 410 purge, expiry ----------

test('410 and 404 from the push service mark the row gone; the scheduled purge deletes it', async () => {
  const env = await makeEnv();
  let gone = new Set();
  const app = makeApp({ statusFor: (url) => (gone.has(url) ? (url.endsWith('4') ? 404 : 410) : 201) });
  const browsers = await seed(app, env, 'game:abc', 4);
  gone = new Set([browsers[0].endpoint, browsers[3].endpoint]);
  const out = await (await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() })).json();
  assert.equal(out.sent + out.gone + out.failed, 4);
  assert.equal(out.gone, 2);
  assert.equal(env.DB.rows().filter((r) => r.status === 'gone').length, 2);
  // gone rows are not sent to again
  app.service.calls.length = 0;
  const again = await (await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() })).json();
  assert.equal(again.sent, 2);
  assert.equal(app.service.calls.length, 2);
  // purge
  const r = await app.worker.scheduled({}, env);
  assert.equal(r.gone, 2);
  const left = env.DB.rows();
  assert.equal(left.length, 2);
  assert.ok(left.every((row) => row.status === 'active'));
  assert.ok(!left.some((row) => gone.has(row.endpoint)));
});

test('other push errors (500, 429, network) keep the row and count as failed', async () => {
  const env = await makeEnv();
  const app = makeApp({ statusFor: (url) => (url.includes('-1-') ? 500 : 429) });
  await seed(app, env, 'game:abc', 2);
  const out = await (await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() })).json();
  assert.deepEqual([out.sent, out.gone, out.failed], [0, 0, 2]);
  assert.equal(env.DB.rows().filter((r) => r.status === 'active').length, 2);
});

test('game-scope rows expire: purge deletes them after their end time; home and console stay', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:old', 2);
  await seed(app, env, 'home', 1, GOOD_ORIGIN);
  await seed(app, env, 'console', 1, 'https://console.corporatetambola.com');
  app.state.now = NOW + 24 * HOUR - 1000;
  assert.equal((await app.worker.scheduled({}, env)).expired, 0);
  assert.equal(env.DB.rows().length, 4);
  app.state.now = NOW + 24 * HOUR + 1000;
  assert.equal((await app.worker.scheduled({}, env)).expired, 2);
  const left = env.DB.rows();
  assert.deepEqual(left.map((r) => r.site).sort(), ['console', 'home']);
});

test('an expired game row is never sent to, even before the purge has run', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 2);
  app.state.now = NOW + 25 * HOUR;
  const out = await (await call(app, env, 'POST', '/send', { body: sendBody('game:abc'), headers: adminHeaders() })).json();
  assert.equal(out.sent, 0);
  assert.equal(app.service.calls.length, 0);
});

test('/purge (admin) deletes every row of one game and nothing else', async () => {
  const env = await makeEnv();
  const app = makeApp();
  await seed(app, env, 'game:abc', 3);
  await seed(app, env, 'game:keep', 1);
  await seed(app, env, 'home', 1, GOOD_ORIGIN);
  const denied = await call(app, env, 'POST', '/purge', { body: { scope: 'game:abc' } });
  assert.equal(denied.status, 401);
  const noHome = await call(app, env, 'POST', '/purge', { body: { scope: 'home' }, headers: adminHeaders() });
  assert.equal(noHome.status, 400);
  const res = await (await call(app, env, 'POST', '/purge', { body: { scope: 'game:abc' }, headers: adminHeaders() })).json();
  assert.equal(res.deleted, 3);
  assert.deepEqual(env.DB.rows().map((r) => r.scope_id ?? r.site).sort(), ['home', 'keep']);
});

test('admin routes do not send CORS headers (browsers cannot call them from a web page)', async () => {
  const env = await makeEnv();
  const res = await call(makeApp(), env, 'POST', '/send', { origin: GOOD_ORIGIN, body: sendBody('game:abc'), headers: adminHeaders() });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});
