# corporate-push: KNOWLEDGE

Version 0.1.0. Not deployed yet. Spec and decisions: [SPEC.md](SPEC.md).

## What it is
- A small Cloudflare Worker with a D1 database.
- A visitor taps "Yes, notify me when this game begins" (or the console / home wording) and allows the browser prompt. The browser gives us a push address and two keys. We save them. Later we send one short message to them.
- Plain code, no libraries. Web Push and VAPID are done with the Workers WebCrypto API.

## What is in this repo
| Path | What |
|---|---|
| `src/worker.js` | The Worker: routes, send, hourly purge |
| `src/webpush.js` | VAPID signing and message encryption (RFC 8292, RFC 8291) |
| `src/security.js` | Allowed sites, per-network limit, size limit, admin key, input checks |
| `src/store.js` | All database calls |
| `migrations/0001_init.sql` | The tables |
| `client/push-optin.js`, `client/push-optin.css` | The button, same file on every site |
| `client/sw-push-snippet.js` | The two handlers a site's service worker needs |
| `scripts/make-vapid.mjs` | Makes a new key pair, prints it to your own terminal only |
| `test/` | `npm test` |

## What it stores (this is personal data)
A browser push address is a stable device-level identifier. Treat the whole table as personal data. On public pages say: "a browser address, not your name, e-mail or phone". Never say "not personal data".

Table `push_subscription`, exactly these columns and no others:

| Column | Meaning |
|---|---|
| `id` | Row number |
| `endpoint_hash` | Fingerprint of address + site + game id (makes a repeat tap harmless) |
| `endpoint` | The browser's push address |
| `p256dh`, `auth` | The browser's two keys |
| `site` | `home`, `console` or `game` |
| `scope_id` | Game id (game rows only) |
| `created_at` | When it was saved |
| `last_ok_at` | Last time the push service accepted a message |
| `expires_at` | Game rows only: when the row is deleted |
| `status` | `active`, or `gone` (waiting for the hourly clean-up) |

Not stored, ever: name, e-mail, phone, IP address, cookie id, user agent, page address. The code rejects any extra field in a request. The caller's network address is used only in memory for the rate limit and is never written anywhere. The test suite fails if a column is added or a personal field is accepted.

Table `push_send_log` (scope, kind, time) only counts home announcements for the "2 a week" rule. No personal data. Rows older than 30 days are deleted.

In the visitor's own browser the page keeps one yes/no flag per scope in local storage (`corporatePush.v1.*`) so it can show the right button. No id.

## Retention rules
| Row | Kept until |
|---|---|
| Game scope | The page tells us when the game's data is deleted (`expires_at`). If it does not, 24 hours after the tap. Never more than 14 days. Cleared every hour. The game's own back end should also call `POST /purge` when it deletes the game, so the rows go at the same moment. |
| Home, console | The person taps "Stop notifications", or the browser answers 404 / 410 (then it is marked `gone` and the next hourly job deletes it) |
| After a game | The page offers "Keep notifying me about new games". One tap saves the browser for `home` and removes the game row |
| Send log | 30 days |

The spec said "daily purge". The job runs every hour instead, because the owner rule says participant information is gone within 24 hours, and a daily job could miss that by up to a day.

Expired game rows are also never sent to, even before the purge runs.

## Routes
| Route | Who | What |
|---|---|---|
| `GET /vapid-public` | Our sites | Public key for the browser |
| `POST /subscribe` | Our sites | Body: `{ "subscription": {endpoint, keys:{p256dh, auth}}, "scope": "home" \| "console" \| "game:<id>", "expires_at": <epoch ms, game only, optional> }` |
| `POST /unsubscribe` | Our sites | Body: `{ "endpoint": "...", "scope": "..." }`. Without `scope`: removes every row of that browser address ("Stop notifications") |
| `POST /send` | Admin key | See below |
| `POST /purge` | Admin key | Body: `{ "scope": "game:<id>" }`. Deletes every row of that game |
| hourly job | Cloudflare cron | Deletes `gone` rows and expired game rows |

Answers are short and generic (`Invalid request`, `Not allowed`, ...). They never say which rule failed.

### Sending
Only two kinds of message exist:
- `game_begins` to `game:<id>` or `console`.
- `announcement` to `home`. At most 2 in any 7 days. The service refuses a third (429).

One call sends to at most 40 browsers (the Cloudflare free plan allows 50 outside calls per request). If there are more, the answer has `next_after_id`. Call again with it. For `home`, also pass back the `campaign` number from the first answer.

```bash
curl -s -X POST "$PUSH_URL/send" \
  -H "Authorization: Bearer $PUSH_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"game:abc123","kind":"game_begins","title":"Your game is starting","body":"Tap to join now.","url":"https://housie.corporatetambola.com/g/abc123"}'
```

Add `"dry_run": true` to only count the people who would get it. `url` must be on one of our own sites.

## Secrets (never in code, never printed, never in chat)
| Name | What |
|---|---|
| `VAPID_PUBLIC` | Public key (the browsers get it from `/vapid-public`) |
| `VAPID_PRIVATE` | Private key |
| `VAPID_SUBJECT` | Contact, `mailto:...` or `https://...` |
| `PUSH_ADMIN_KEY` | At least 32 random characters. Shorter or missing = `/send` refuses everyone |

Make the key pair on your own computer: `node scripts/make-vapid.mjs`. It prints to that terminal only and writes no file. Then, for each value: `npx wrangler secret put <NAME>` and paste it when asked.

If `VAPID_PUBLIC` ever changes, every saved browser stops working and people must tap the button again. Keep the pair safe.

## Which sites may call it
- Built in: `home`, `console`, `housie`, `luck`, `bingo` on `corporatetambola.com` (https, standard port only).
- More game hosts: put the host names (no `https://`) in `ALLOWED_ORIGINS_EXTRA` in `wrangler.toml`.
- Previews: `<project>.pages.dev` and `<anything>.<project>.pages.dev`, only for project names in `PAGES_PROJECTS`. Empty = no previews allowed (safe default).
- Browsers' push addresses must be on the known push services (Google, Mozilla, Apple, Microsoft). Anything else is refused, so the service cannot be used to call other addresses.

## Deploy (a person does this, after two independent audits of the exact commit)
1. `npx wrangler d1 create corporate-push`. Put the id it prints into `wrangler.toml` (`database_id`).
2. `npx wrangler d1 migrations apply corporate-push --remote`
3. Make and set the four secrets (above).
4. Set `ALLOWED_ORIGINS_EXTRA` and `PAGES_PROJECTS`, and the route / custom domain for the service.
5. `npx wrangler deploy`
6. Check: `GET /vapid-public` from an allowed site returns a key. `POST /send` without the key returns 401. Then `dry_run` to a test game.

## Roll back
- Code: `npx wrangler rollback` (goes back to the previous version). Or redeploy the previous git tag.
- Database: migration 0001 only creates tables, so there is nothing to undo. To wipe everything on purpose: `DELETE FROM push_subscription;` in the D1 console.
- To switch the feature off at once without deleting: remove the route, or rotate `PUSH_ADMIN_KEY`. Pages that include `push-optin.js` then just show a failure message when tapped.
- A wrongly counted home send (for example a test) can be removed with `DELETE FROM push_send_log WHERE id = <campaign>;`

## Putting it on a site (later, per product repo)
1. Copy `client/push-optin.js` and `client/push-optin.css` unchanged. Add the block shown at the top of `push-optin.js`.
2. Add the two handlers from `client/sw-push-snippet.js` to the site's existing service worker. Keep its other code as it is.
3. Privacy page wording: "a browser address, not your name, e-mail or phone".
4. When a game's data is deleted, call `POST /purge` for that game. After the game, set `data-push-ended="true"` (or fire the `corporatepush:game-ended` event on the block) so the page offers "Keep notifying me about new games".

## Behaviour to know
- The browser prompt opens only after the tap. Never on page load.
- iPhone and iPad: works only after "Add to Home Screen" (iOS 16.4 or newer). The block shows that note and keeps the button off.
- "Stop notifications" removes our copy of the browser address, then removes the browser's own subscription. It stops every scope for that browser on that site. If our server cannot be reached, the browser is still switched off and the address is deleted the next time we try to send to it.
- A browser has one push address per site. Two games on the same game site share it. Each game is its own row.
- One address can hold at most 10 rows (stops one browser filling the table).
- Rate limit: 120 calls a minute per network for the public routes (IPv6: per /64), 30 for admin. Set in `wrangler.toml` (`[[ratelimits]]`). A big office behind one address is why the public number is not small.

## Not done / not in this version
- Not deployed, no Cloudflare resources created, no real message ever sent. Tests use fake browsers and a fake push service.
- No `pushsubscriptionchange` handling: a browser that renews its address needs one more tap.
- Ad pixels: out of scope (SPEC.md).
