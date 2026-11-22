import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { b64uDecode, b64uEncode, encryptPayload, vapidAuthorization, sendWebPush } from '../src/webpush.js';
import { makeBrowser, makeVapid, decryptForBrowser, NOW } from './helpers.js';

const { subtle } = webcrypto;

test('encryption matches the RFC 8291 appendix A test vector', async () => {
  const asPublic = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
  const pub = b64uDecode(asPublic);
  const senderPrivate = await subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', x: b64uEncode(pub.slice(1, 33)), y: b64uEncode(pub.slice(33)) },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const senderPublic = await subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const out = await encryptPayload({
    plaintext: 'When I grow up, I want to be a watermelon',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    testHooks: { salt: b64uDecode('DGv6ra1nlYgDCS1FRnbzlw'), senderKeyPair: { privateKey: senderPrivate, publicKey: senderPublic } },
  });
  assert.equal(
    b64uEncode(out),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  );
});

test('a browser can decrypt what we send (round trip)', async () => {
  const browser = await makeBrowser();
  const body = await encryptPayload({ plaintext: '{"title":"Hello"}', p256dh: browser.keys.p256dh, auth: browser.keys.auth });
  assert.equal(await decryptForBrowser(browser, body), '{"title":"Hello"}');
});

test('encryption refuses bad keys and oversized payloads', async () => {
  const browser = await makeBrowser();
  await assert.rejects(encryptPayload({ plaintext: 'x', p256dh: 'AAAA', auth: browser.keys.auth }));
  await assert.rejects(encryptPayload({ plaintext: 'x', p256dh: browser.keys.p256dh, auth: 'AAAA' }));
  await assert.rejects(encryptPayload({ plaintext: 'x'.repeat(4000), p256dh: browser.keys.p256dh, auth: browser.keys.auth }));
});

test('VAPID header is a valid ES256 token for the push service address', async () => {
  const v = await makeVapid();
  const header = await vapidAuthorization({
    audience: 'https://fcm.googleapis.com',
    subject: v.VAPID_SUBJECT,
    publicKey: v.VAPID_PUBLIC,
    privateKey: v.VAPID_PRIVATE,
    nowMs: NOW,
  });
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(m, 'header shape');
  assert.equal(m[4], v.VAPID_PUBLIC);
  const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, v.VAPID_SUBJECT);
  assert.ok(claims.exp > NOW / 1000 && claims.exp <= NOW / 1000 + 24 * 3600, 'exp within 24 hours');
  const pub = await subtle.importKey('raw', b64uDecode(v.VAPID_PUBLIC), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64uDecode(m[3]), new TextEncoder().encode(`${m[1]}.${m[2]}`));
  assert.ok(ok, 'signature verifies with the public key');
});

test('sendWebPush sends the right headers and reports the status', async () => {
  const v = await makeVapid();
  const browser = await makeBrowser();
  let seen;
  const res = await sendWebPush({
    subscription: { endpoint: browser.endpoint, ...browser.keys },
    payload: '{"title":"x"}',
    vapid: { subject: v.VAPID_SUBJECT, publicKey: v.VAPID_PUBLIC, privateKey: v.VAPID_PRIVATE },
    ttl: 600,
    urgency: 'high',
    nowMs: NOW,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(null, { status: 201 });
    },
  });
  assert.equal(res.status, 201);
  assert.equal(seen.url, browser.endpoint);
  assert.equal(seen.init.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(seen.init.headers.TTL, '600');
  assert.equal(seen.init.headers.Urgency, 'high');
  assert.match(seen.init.headers.Authorization, /^vapid t=/);
  const failed = await sendWebPush({
    subscription: { endpoint: browser.endpoint, ...browser.keys },
    payload: 'x',
    vapid: { subject: v.VAPID_SUBJECT, publicKey: v.VAPID_PUBLIC, privateKey: v.VAPID_PRIVATE },
    ttl: 60,
    nowMs: NOW,
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(failed.status, 0);
});
