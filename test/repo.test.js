import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { b64uDecode } from '../src/webpush.js';

const root = new URL('..', import.meta.url).pathname;
const read = (f) => readFileSync(join(root, f), 'utf8');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (['.git', 'node_modules', '.wrangler'].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test('wrangler.toml has placeholders only: no real ids, no secrets, nothing that deploys by itself', () => {
  const t = read('wrangler.toml');
  assert.match(t, /database_id = "REPLACE_WITH_D1_DATABASE_ID"/);
  assert.match(t, /workers_dev = false/);
  assert.ok(!/[0-9a-f]{32}/i.test(t), 'no 32-character hex id');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(t), 'no uuid');
  assert.ok(!/^\s*(VAPID_|PUSH_ADMIN)/m.test(t.replace(/^\s*#.*$/gm, '')), 'secret names are not set as vars');
  assert.ok(!/^\s*routes?\s*=/m.test(t.replace(/^\s*#.*$/gm, '')), 'no route is set');
});

test('no key, token or secret file is committed', () => {
  const files = walk(root).filter((f) => !f.includes('/test/'));
  const bad = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) bad.push(`${f}: pem`);
    if (/\b(VAPID_PRIVATE|PUSH_ADMIN_KEY)\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/.test(text)) bad.push(`${f}: secret value`);
    if (/\bB[A-Za-z0-9_-]{86}\b/.test(text) && !f.endsWith('SPEC.md')) bad.push(`${f}: looks like a push public key`);
  }
  assert.deepEqual(bad, []);
  const ignore = read('.gitignore');
  for (const p of ['.dev.vars', '.env']) assert.ok(ignore.includes(p), `${p} is ignored`);
});

test('only example.com addresses appear in code, tests, docs', () => {
  const files = walk(root).filter((f) => /\.(js|mjs|md|json|toml|sql|css)$/.test(f) && !f.includes('/.git/'));
  const bad = [];
  for (const f of files) {
    for (const m of read(f.slice(root.length)).matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
      if (!/^example\.com$/.test(m[1]) && !m[0].startsWith('push-admin@your-company-domain')) bad.push(`${f}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, [], 'only @example.com fixtures (docs may show the your-company-domain placeholder)');
});

test('make-vapid prints a usable key pair to the terminal and writes no file', () => {
  const before = walk(root).length;
  const r = spawnSync(process.execPath, [join(root, 'scripts/make-vapid.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const pub = /^VAPID_PUBLIC=([A-Za-z0-9_-]+)$/m.exec(r.stdout)?.[1];
  const priv = /^VAPID_PRIVATE=([A-Za-z0-9_-]+)$/m.exec(r.stdout)?.[1];
  assert.ok(pub && priv, 'both lines present');
  assert.equal(b64uDecode(pub).length, 65);
  assert.equal(b64uDecode(priv).length, 32);
  assert.equal(walk(root).length, before, 'no file written');
  const r2 = spawnSync(process.execPath, [join(root, 'scripts/make-vapid.mjs')], { encoding: 'utf8' });
  assert.notEqual(/^VAPID_PRIVATE=(.+)$/m.exec(r2.stdout)?.[1], priv, 'every run is a new pair');
  const src = read('scripts/make-vapid.mjs');
  assert.ok(!/writeFile|appendFile|createWriteStream|fetch\(|https?:\/\/[a-z]/i.test(src.replace(/^\s*\/\/.*$/gm, '')), 'script only prints');
});

test('version files agree', () => {
  const pkg = JSON.parse(read('package.json'));
  const ver = JSON.parse(read('version.json'));
  assert.equal(pkg.version, '0.1.0');
  assert.equal(ver.version, pkg.version);
  assert.match(read('CHANGELOG.md'), new RegExp(`\\b${pkg.version.replace(/\./g, '\\.')}\\b`));
});

test('the worker has no Node-only imports', () => {
  for (const f of readdirSync(join(root, 'src'))) {
    const text = read(`src/${f}`);
    assert.ok(!/from ['"]node:|require\(|from ['"]crypto['"]|from ['"]buffer['"]|\bBuffer\./.test(text), `${f} is Workers-safe`);
  }
});

// ---------- client ----------

test('client: exact wording from SPEC.md, and the prompt is only opened from the tap', () => {
  const js = read('client/push-optin.js');
  for (const s of [
    'Yes, notify me when this game begins',
    'Yes, notify me when my game begins',
    'Yes, notify me about new games and offers',
    'Stop notifications',
    'Keep notifying me about new games',
    'Add to Home Screen first',
    'not your name, e-mail or phone',
  ]) assert.ok(js.includes(s), s);
  assert.ok(!/not personal data/i.test(js), 'never claims "not personal data"');
  assert.equal(js.match(/requestPermission\(/g).length, 1, 'exactly one place asks');
  const at = js.indexOf('requestPermission(');
  const before = js.slice(0, at);
  assert.ok(before.lastIndexOf("addEventListener('click'") > before.lastIndexOf('function mountAll'), 'asked inside the click handler');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(js), 'text only, never HTML');
  assert.ok(!/document\.cookie/.test(js), 'no cookies');
  assert.ok(/credentials: 'omit'/.test(js), 'requests carry no cookies');
  execFileSync(process.execPath, ['--check', join(root, 'client/push-optin.js')]);
  execFileSync(process.execPath, ['--check', join(root, 'client/sw-push-snippet.js')]);
});

test('client: service-worker snippet has push and notificationclick handlers and always shows a notification', () => {
  const sw = read('client/sw-push-snippet.js');
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /addEventListener\('notificationclick'/);
  assert.match(sw, /showNotification\(/);
  assert.ok(!/addEventListener\('fetch'/.test(sw), 'does not touch fetch handling');
});

test('client: real-browser check (runs when Playwright is installed)', { timeout: 120000 }, (t) => {
  let has = true;
  try {
    createRequire(import.meta.url)('playwright');
  } catch {
    has = false;
  }
  if (!has) return t.skip('playwright not installed');
  const r = spawnSync(process.execPath, [join(root, 'test/browser-check.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n') || r.stderr.slice(0, 500));
});
