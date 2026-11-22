# Changelog

Plain notes, newest first.

## 0.1.0 (22 Nov 2026)

First version. Service and shared client file only. Not deployed. No site uses it yet.

- New: a small Cloudflare service that saves a browser for "notify me when the game begins" and sends the message later.
- New: saves only the browser's push address and its two keys, the site (home / console / game), the game id (game links only), created time and last success time. No name, e-mail, phone, IP or cookie id. Treated as personal data.
- New: game rows are deleted with the game (default 24 hours, never more than 14 days), checked every hour. Home and console rows stay until the person turns them off or the browser says the address is gone (404 / 410).
- New: `POST /subscribe`, `POST /unsubscribe`, `GET /vapid-public`, `POST /send` (admin key), `POST /purge` (admin key, deletes one game's rows).
- New: only our own sites may call it (home, console, housie, luck, bingo and extra hosts we list, plus our own pages.dev previews). Limits per network, small request size, short generic error messages.
- New: sending follows the purpose rule: game and console = "game begins" only. Home = announcements, at most 2 in 7 days.
- New: `client/push-optin.js` and `client/push-optin.css`: one button with the agreed wording, asks the browser only after the tap, "Stop notifications", iPhone note ("Add to Home Screen first").
- New: `client/sw-push-snippet.js`: the two handlers (`push`, `notificationclick`) a site's service worker needs.
- New: `scripts/make-vapid.mjs` makes a new key pair and prints it to your own terminal only.
- New: tests (`npm test`) and an optional real-browser check (`npm run test:browser`).
