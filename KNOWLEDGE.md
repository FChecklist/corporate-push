# corporate-push: KNOWLEDGE

Version 0.2.1 (fixes from the audits of 0.1.0 and 0.2.0). Not deployed yet. Spec and decisions: [SPEC.md](SPEC.md).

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
| `migrations/0001_init.sql`, `0002_hardening.sql` | The tables, then the failure counter and campaign tracking. Apply both, in order |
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
| `fail_count` | How many times in a row the push service refused (400 / 401 / 403). Reset by a success. Not personal data |

Not stored, ever: name, e-mail, phone, IP address, cookie id, user agent, page address. The code rejects any extra field in a request. We do not store the caller's network address. It is passed to Cloudflare's rate limiter (and Cloudflare's own edge logs see it, as for any website), and is held in memory for the small fallback limit. We never write it to our database or logs. The test suite fails if a column is added or a personal field is accepted.

Table `push_send_log` (scope, kind, time, and for a home send a fingerprint of the message and how far it got) keeps the "2 a week" rule. No personal data. Rows older than 30 days are deleted.

In the visitor's own browser the page keeps one yes/no flag per scope in local storage (`corporatePush.v1.*`) so it can show the right button, plus (only after a Stop whose server call failed) the push address to retry the delete (`corporatePush.v1pending`). No id.

## Retention rules
| Row | Kept until |
|---|---|
| Game scope | 24 hours after the tap, at most. A page may ask for an earlier end (`expires_at`), never a later one, and tapping again does not extend it. The game's own back end should call `POST /purge` when it deletes the game. Only the owner / admin can keep a game longer, with `POST /extend` (up to 14 days from now). Cleared every hour. |
| Home, console | The person taps "Stop notifications", or the browser answers 404 / 410, or the push service refuses 3 sends in a row with 400 / 401 / 403 (then it is marked `gone` and the next hourly job deletes it). The daily job also deletes rows that have been failing for 30 days with no success, and rows with no success for 365 days. |
| After a game | The page offers "Keep notifying me about new games". One tap saves the browser for `home` and removes the game row |
| Send log | 30 days |

Jobs: hourly (`17 * * * *`) deletes `gone` rows and expired game rows. Daily (`43 3 * * *`) deletes stale rows. The spec said "daily purge"; the hourly job exists because the owner rule says participant information is gone within 24 hours and a daily job could miss that by a day. BOSS should confirm both.

5xx, 429 and network errors from a push service are NOT counted as failures (a push-service outage must not delete people). After rotating `VAPID_PUBLIC` the old rows get 401 / 403 and clear themselves after 3 sends.

Expired game rows are also never sent to, even before the purge runs.

## Routes
| Route | Who | What |
|---|---|---|
| `GET /vapid-public` | Our sites | Public key for the browser |
| `POST /subscribe` | Our sites | Body: `{ "subscription": {endpoint, keys:{p256dh, auth}}, "scope": "home" \| "console" \| "game:<id>", "expires_at": <epoch ms, game only, optional, can only shorten the 24 hours> }` |
| `POST /unsubscribe` | Our sites | Body: `{ "endpoint": "...", "scope": "..." }`. Without `scope`: removes every row of that browser address ("Stop notifications") |
| `POST /send` | Admin key | See below |
| `POST /purge` | Admin key | Body: `{ "scope": "game:<id>" }`. Deletes every row of that game |
| `POST /extend` | Admin key | Body: `{ "scope": "game:<id>", "expires_at": <epoch ms> }`. Keeps that game's rows longer, at most 14 days from now. The only way past 24 hours |
| hourly + daily jobs | Cloudflare cron | See Retention rules |

Answers are short and generic (`Invalid request`, `Not allowed`, ...). They never say which rule failed.

### Sending
Only two kinds of message exist:
- `game_begins` to `game:<id>` or `console`.
  - **`console` is one shared scope.** Every console browser gets every console message, so the service accepts a console message only with the console home page as its link (`https://console.corporatetambola.com/`, no path, no query, no game id). Write the text generically ("Your game is starting"), never a game name or a join link. A message "for my game only" is not possible with this version (see SPEC.md, "Console").
- `announcement` to `home`. At most 2 in any 7 days. The service refuses a third (429). The check and the log entry are one step, so two sends at the same moment cannot both pass. A home send remembers its message; a later page must carry the same message and be the exact next page (`after_id` = the last `next_after_id`), and a page can be sent only once (a retried page gets 400, never a repeat send).

One call sends to at most 40 browsers (the Cloudflare free plan allows 50 outside calls per request). If there are more, the answer has `next_after_id`. Call again with it. For `home`, also pass back the `campaign` number from the first answer.

```bash
curl -s -X POST "$PUSH_URL/send" \
  -H "Authorization: Bearer $PUSH_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"scope":"game:abc123","kind":"game_begins","title":"Your game is starting","body":"Tap to join now.","url":"https://housie.corporatetambola.com/g/abc123"}'
```

Add `"dry_run": true` to only count the people who would get it. `url` must be on one of our own sites.

If an answer has `"suspect_config": true`, a whole page of 5 or more people was refused by the push services. That points at our own setup (a wrong VAPID key pair or subject, for example), not at dead browsers, so nobody is counted against and nobody is deleted. Fix the setup before sending again.

## Secrets (never in code, never printed, never in chat)
| Name | What |
|---|---|
| `VAPID_PUBLIC` | Public key (the browsers get it from `/vapid-public`) |
| `VAPID_PRIVATE` | Private key |
| `VAPID_SUBJECT` | Contact, `mailto:...` or `https://...` |
| `PUSH_ADMIN_KEY` | 32 or more random characters, for example `openssl rand -hex 32`. Shorter or missing = every admin route refuses everyone. The service checks only the length, so make it random yourself |

Make the key pair on your own computer: `node scripts/make-vapid.mjs`. It prints to that terminal only and writes no file. Then, for each value: `npx wrangler secret put <NAME>` and paste it when asked.

If `VAPID_PUBLIC` ever changes, every saved browser stops working and people must tap the button again. Keep the pair safe.

## Which sites may call it
- Built in: `home`, `console`, `housie`, `luck`, `bingo` on `corporatetambola.com` (https, standard port only).
- More game hosts: put the host names (no `https://`) in `ALLOWED_ORIGINS_EXTRA` in `wrangler.toml`.
- Previews: `<project>.pages.dev` and `<anything>.<project>.pages.dev`, only for project names in `PAGES_PROJECTS`. Empty = no previews allowed (safe default).
- Browsers' push addresses must be on the known push services (Google, Mozilla, Apple, Microsoft). Anything else is refused, so the service cannot be used to call other addresses.

## Deploy (a person does this, after two independent audits of the exact commit)
1. `npx wrangler d1 create corporate-push`. Put the id it prints into `wrangler.toml` (`database_id`).
2. `npx wrangler d1 migrations apply corporate-push --remote` (applies 0001, 0002 and 0003; 0003 adds the row counters and two triggers, so check that it ran: `SELECT * FROM push_counter;` must show a `total` row)
3. Make and set the four secrets (above).
4. Set `ALLOWED_ORIGINS_EXTRA` and `PAGES_PROJECTS`, and the route / custom domain for the service.
5. `npx wrangler deploy`
6. Check: `GET /vapid-public` from an allowed site returns a key. `POST /send` without the key returns 401. Then `dry_run` to a test game.
7. Prove the limiter is live: call `POST /subscribe` with a bad body 25 times in a minute from one place. A 429 must appear (a 503 means the sign-up limiter binding is missing: fix it before any site goes live).

## Roll back
- Code: `npx wrangler rollback` (goes back to the previous version). Or redeploy the previous git tag.
- Database: migrations 0001 and 0002 only add tables, columns and indexes, so there is nothing to undo (the added columns are harmless to older code). To wipe everything on purpose: `DELETE FROM push_subscription;` in the D1 console.
- To switch the feature off at once without deleting: remove the route, or rotate `PUSH_ADMIN_KEY`. Pages that include `push-optin.js` then just show a failure message when tapped.
- A wrongly counted home send (for example a test) can be removed with `DELETE FROM push_send_log WHERE id = <campaign>;`

## Putting it on a site (later, per product repo)
1. Copy `client/push-optin.js` and `client/push-optin.css` unchanged. Add the block shown at the top of `push-optin.js`.
2. Add the two handlers from `client/sw-push-snippet.js` to the site's existing service worker. Keep its other code as it is.
3. Privacy page wording: "a browser address, not your name, e-mail or phone".
4. When a game's data is deleted, call `POST /purge` for that game. If a game starts more than 24 hours after people tap the button, call `POST /extend` for that game (up to 14 days) or the rows end before the game begins. After the game, set `data-push-ended="true"` (or fire the `corporatepush:game-ended` event on the block) so the page offers "Keep notifying me about new games".

## Behaviour to know
- The browser prompt opens only after the tap. Never on page load.
- iPhone and iPad: works only after "Add to Home Screen" (iOS 16.4 or newer). The block shows that note and keeps the button off.
- "Stop notifications" removes our copy of the browser address, then removes the browser's own subscription. It stops every scope for that browser on that site. If our server cannot be reached, the browser is still switched off and the delete is retried on the next page load.
- A browser has one push address per site. Two games on the same game site share it. Each game is its own row.
- One address can hold at most 10 rows (stops one browser filling the table).
- Rate limits per network (Cloudflare `[[ratelimits]]` bindings, all three required): public routes 120 a minute, **sign-ups 20 a minute**, admin 30 a minute. IPv6 is counted per /64. A big office behind one address is why the public number is not small. If `RATE_LIMIT_SUBSCRIBE` is missing, `POST /subscribe` answers 503 and the worker logs it. If the other two are missing the worker logs it and uses 20 / 5 a minute per isolate. We do not store network addresses, so there is no "per network per hour" counter in the database.
- Row caps (no network address needed): 20000 rows in total, 5000 per scope (home, console, each game), 5000 new rows per UTC day. When full, a new sign-up gets 429 and nothing is written. A browser that is already saved can still refresh. Change them with `MAX_ROWS_TOTAL`, `MAX_ROWS_PER_SCOPE`, `MAX_NEW_ROWS_PER_DAY` in `wrangler.toml`.
- Why those numbers: the D1 free plan allows about 100,000 row writes a day (check the current figure before launch). One new row writes the row, 4 index entries and 3 counter updates (about 8 writes), and deleting it about 7, so 5000 new rows a day that are all deleted again is about 75,000 writes. That is close to the limit, so lower `MAX_NEW_ROWS_PER_DAY` on the free plan, or use a paid plan. The rest is left for sends, marks and the purge jobs, so a flood cannot use up the allowance and stop the purge (which would break the 24-hour rule). The price: a determined flooder can fill the daily cap and block real sign-ups until it frees up. That is a nuisance, not a data risk. If it ever happens, add Cloudflare Turnstile to the button (not built).
- Origin checks are a browser rule only. A script can send any `Origin`. The caps and limits above are the real defence. Each site may only save its own kind: home page = `home`, console = `console`, game sites = `game:<id>` and `home` (the Keep tap).
- "Stop notifications" is on every page that shows the button, in every state, with no condition. It works even if the page forgot it had subscribed. If the server cannot be reached, the address is remembered in this browser and the delete is retried on the next page load. The privacy link is required: without `data-push-privacy` the block shows nothing.
- Open for BOSS: a game can be sent to more than once (no one-send-per-game guard; it was not in the spec). Console has no cap either. CI runs `npm test` only (the real-browser check runs where Playwright is installed). Actions in CI are pinned by version tag, not by commit hash.

## Not done / not in this version
- Not deployed, no Cloudflare resources created, no real message ever sent. Tests use fake browsers and a fake push service.
- No `pushsubscriptionchange` handling: a browser that renews its address needs one more tap.
- Ad pixels: out of scope (SPEC.md).
