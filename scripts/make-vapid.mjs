#!/usr/bin/env node
// Makes a NEW VAPID key pair and prints it to THIS terminal only.
// It writes no file and sends nothing anywhere. Run it on your own computer:
//   node scripts/make-vapid.mjs
// Then store each value as a Worker secret (see KNOWLEDGE.md). Do not paste the
// private value into chat, e-mail, tickets, code or a pull request.

import { webcrypto } from 'node:crypto';

const { subtle } = webcrypto;

function b64u(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicRaw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey)); // 65 bytes
const jwk = await subtle.exportKey('jwk', pair.privateKey);

process.stdout.write(
  [
    '# New VAPID key pair. Shown once. Not saved anywhere by this script.',
    '# Put each value into Cloudflare with: npx wrangler secret put <NAME>',
    '',
    `VAPID_PUBLIC=${b64u(publicRaw)}`,
    `VAPID_PRIVATE=${jwk.d}`,
    '',
    '# Also set: VAPID_SUBJECT (for example mailto:push-admin@your-company-domain) and',
    '# PUSH_ADMIN_KEY (at least 32 random characters). Changing VAPID_PUBLIC later makes',
    '# every saved browser invalid, so keep this pair safe.',
    '',
  ].join('\n'),
);
