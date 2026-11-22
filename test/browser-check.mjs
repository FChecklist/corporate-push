// OPTIONAL real-browser check of client/push-optin.js (needs Playwright + Chromium; skipped if absent).
//   node test/browser-check.mjs
// The push APIs are replaced by stubs, so no real notification and no network call happens.
import { readFileSync } from 'node:fs';

import { createRequire } from 'node:module';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.log('SKIP: playwright is not installed');
  process.exit(0);
}

const js = readFileSync(new URL('../client/push-optin.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../client/push-optin.css', import.meta.url), 'utf8');
const PAGE = 'https://housie.corporatetambola.com/g/abc';
const API = 'https://push.example.com';

const stubs = `
  window.__log = [];
  const keyBytes = new Uint8Array(65); keyBytes[0] = 4;
  let sub = null;
  const fakeSub = () => ({
    endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-1234567890',
    options: { applicationServerKey: keyBytes.buffer },
    toJSON() { return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: 'AAA', auth: 'BBB' } }; },
    async unsubscribe() { window.__log.push('browser-unsubscribe'); sub = null; return true; },
  });
  const reg = { pushManager: {
    async getSubscription() { return sub; },
    async subscribe(o) { window.__log.push('browser-subscribe:' + o.userVisibleOnly); sub = fakeSub(); return sub; },
  } };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    async getRegistration() { return reg; }, ready: Promise.resolve(reg), async register() { return reg; } } });
  window.PushManager = window.PushManager || function () {};
  let perm = window.__perm || 'default';
  window.Notification = { get permission() { return perm; },
    requestPermission() { window.__log.push('requestPermission'); perm = window.__answer || 'granted'; return Promise.resolve(perm); } };
`;

let failures = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
}

async function open(browser, { ua, answer = 'granted', standalone = false, attrs = '', api = true } = {}) {
  const ctx = await browser.newContext({ userAgent: ua, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const requests = [];
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === API) {
      requests.push({ method: req.method(), path: url.pathname, body: req.postData() });
      const body = url.pathname === '/vapid-public' ? { key: 'AAAA' } : { ok: true };
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
    }
    if (url.origin === 'https://housie.corporatetambola.com') {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><meta charset=utf-8><style>${css}</style></head><body>
          <div id=box data-push-optin data-push-api="${API}" data-push-site="game" data-push-game-id="abc" data-push-privacy="/privacy" ${attrs}></div></body></html>`,
      });
    }
    return route.abort();
  });
  await page.addInitScript(`window.__answer=${JSON.stringify(answer)};` + (standalone ? `Object.defineProperty(navigator,'standalone',{value:true});` : '') + stubs);
  await page.goto(PAGE);
  await page.addScriptTag({ content: js });
  return { page, requests, ctx };
}

const browser = await chromium.launch();

// 1. desktop: nothing asked on load, exact wording, tap -> ask -> subscribe -> Stop
{
  const { page, requests, ctx } = await open(browser);
  await page.waitForSelector('.cp-optin__btn');
  check('exact game wording', (await page.textContent('.cp-optin__btn:not([hidden])')) === 'Yes, notify me when this game begins');
  check('permission NOT asked on page load', !(await page.evaluate('window.__log')).includes('requestPermission'));
  check('no server call on page load', requests.length === 0);
  await page.click('.cp-optin__btn');
  await page.waitForSelector('.cp-optin__stop:not([hidden])');
  const log = await page.evaluate('window.__log');
  check('permission asked once, after the tap', log.filter((x) => x === 'requestPermission').length === 1);
  check('userVisibleOnly subscribe', log.includes('browser-subscribe:true'));
  const sub = requests.find((r) => r.path === '/subscribe');
  const body = JSON.parse(sub.body);
  check('subscribe body is only subscription(endpoint+keys) and scope', JSON.stringify(Object.keys(body).sort()) === '["scope","subscription"]' && JSON.stringify(Object.keys(body.subscription).sort()) === '["endpoint","keys"]' && body.scope === 'game:abc');
  check('Stop notifications shown', (await page.textContent('.cp-optin__stop')) === 'Stop notifications');
  check('on-state message', /Notifications are on/.test(await page.textContent('.cp-optin__status')));
  check('privacy line + link', /not your name, e-mail or phone/.test(await page.textContent('.cp-optin__privacy')) && (await page.getAttribute('.cp-optin__privacy a', 'href')) === '/privacy');
  await page.click('.cp-optin__stop');
  await page.waitForSelector('.cp-optin__btn:not([hidden])');
  const un = requests.find((r) => r.path === '/unsubscribe');
  check('stop calls /unsubscribe with the endpoint only', un && JSON.stringify(Object.keys(JSON.parse(un.body))) === '["endpoint"]');
  check('stop removes the browser subscription', (await page.evaluate('window.__log')).includes('browser-unsubscribe'));
  await page.screenshot({ path: process.env.SHOT || '/dev/null' }).catch(() => {});
  await ctx.close();
}

// 2. permission denied -> clear message, nothing saved
{
  const { page, requests, ctx } = await open(browser, { answer: 'denied' });
  await page.click('.cp-optin__btn');
  await page.waitForFunction(() => /blocked/.test(document.querySelector('.cp-optin__status').textContent));
  check('denied: nothing sent to server', requests.length === 0);
  await ctx.close();
}

// 3. iPhone in Safari (not on Home Screen): note shown, button off, no prompt
{
  const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
  const { page, ctx } = await open(browser, { ua });
  const note = await page.textContent('.cp-optin__note');
  check('iPhone note says Add to Home Screen first', /Add to Home Screen first/.test(note));
  check('iPhone button is disabled', await page.isDisabled('.cp-optin__btn'));
  await page.click('.cp-optin__btn', { force: true }).catch(() => {});
  check('iPhone: permission not asked', !(await page.evaluate('window.__log')).includes('requestPermission'));
  await ctx.close();
}

// 4. home and console wording
for (const [site, text] of [['home', 'Yes, notify me about new games and offers'], ['console', 'Yes, notify me when my game begins']]) {
  const { page, ctx } = await open(browser, { attrs: `data-push-site-override` });
  await page.evaluate((s) => { document.getElementById('box').innerHTML = ''; delete document.getElementById('box').__corporatePush; window.CorporatePush.mount(document.getElementById('box'), { site: s, api: 'https://push.example.com' }); }, site);
  check(`exact ${site} wording`, (await page.textContent('.cp-optin__btn:not([hidden])')) === text);
  await ctx.close();
}

await browser.close();
console.log(failures ? `${failures} FAILED` : 'all browser checks passed');
process.exit(failures ? 1 : 0);
