// Web Push for Cloudflare Workers. WebCrypto only: no Node-only libraries.
//   - VAPID (RFC 8292): ES256 signed token proves the message comes from us.
//   - Message encryption (RFC 8291, aes128gcm content coding).
// Secrets are passed in by the caller. Nothing here logs or returns a key.

const enc = new TextEncoder();

export function b64uEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) {
    throw new Error('bad base64url');
  }
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------- VAPID ----------

const vapidKeyCache = new Map(); // public key -> CryptoKey (non-extractable)

export async function importVapidPrivateKey(publicB64u, privateB64u) {
  const cached = vapidKeyCache.get(publicB64u);
  if (cached && cached.priv === privateB64u) return cached.key;
  const pub = b64uDecode(publicB64u);
  const d = b64uDecode(privateB64u);
  if (pub.length !== 65 || pub[0] !== 4 || d.length !== 32) throw new Error('bad vapid key');
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: b64uEncode(pub.slice(1, 33)),
    y: b64uEncode(pub.slice(33, 65)),
    d: privateB64u,
    ext: false,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidKeyCache.set(publicB64u, { key, priv: privateB64u });
  return key;
}

export function validVapidSubject(subject) {
  return typeof subject === 'string' && /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject);
}

// Returns the value for the HTTP "Authorization" header.
export async function vapidAuthorization({ audience, subject, publicKey, privateKey, nowMs }) {
  const key = await importVapidPrivateKey(publicKey, privateKey);
  const header = b64uEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64uEncode(
    enc.encode(JSON.stringify({ aud: audience, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject })),
  );
  const input = `${header}.${claims}`;
  // WebCrypto ECDSA returns the raw r||s form (64 bytes), which is what JWT ES256 needs.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(input)));
  return `vapid t=${input}.${b64uEncode(sig)}, k=${publicKey}`;
}

// ---------- Payload encryption (RFC 8291) ----------

async function hkdf(ikmBytes, salt, info, lengthBytes) {
  const key = await crypto.subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, lengthBytes * 8);
  return new Uint8Array(bits);
}

// `testHooks` (salt, senderKeyPair) exist only so the RFC test vector can be checked.
export async function encryptPayload({ plaintext, p256dh, auth, testHooks }) {
  const uaPublic = b64uDecode(p256dh); // 65 bytes
  const authSecret = b64uDecode(auth); // 16 bytes
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error('bad subscription keys');
  const data = typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext;
  if (data.length > 3800) throw new Error('payload too large'); // one 4096-byte record

  const salt = testHooks?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const sender = testHooks?.senderKeyPair ?? (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']));
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', sender.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, sender.privateKey, 256));

  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(ecdh, authSecret, keyInfo, 32);
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);

  const record = concat(data, new Uint8Array([2])); // 0x02 = last record delimiter, no padding
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, record));

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublic.length;
  return concat(header, asPublic, cipher);
}

// ---------- Sending ----------

// Returns { status } where status is the push service's HTTP status, or 0 if the call failed.
export async function sendWebPush({ subscription, payload, vapid, ttl, urgency, fetchImpl, nowMs, authCache }) {
  const url = new URL(subscription.endpoint);
  const audience = url.origin;
  let authorization = authCache?.get(audience);
  if (!authorization) {
    authorization = await vapidAuthorization({ audience, ...vapid, nowMs });
    authCache?.set(audience, authorization);
  }
  const body = await encryptPayload({ plaintext: payload, p256dh: subscription.p256dh, auth: subscription.auth });
  const headers = {
    Authorization: authorization,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(ttl),
    Urgency: urgency || 'normal',
  };
  try {
    const res = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual', // a push service never redirects; never follow one
      signal: AbortSignal.timeout(7000),
    });
    // We never read the response body; it can echo the address.
    try {
      await res.body?.cancel();
    } catch {}
    return { status: res.status };
  } catch {
    return { status: 0 };
  }
}
