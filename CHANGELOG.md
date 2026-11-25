# Changelog

Plain notes, newest first.

## 0.2.1 (25 Nov 2026)

Fixes what the second audit found on 0.2.0. Still not deployed. No site uses it yet.

- Fixed: a sign-up no longer reads the whole table to check the caps. The database now keeps its own row counts (a small `push_counter` table kept right by the database itself), so every check is a few quick lookups. A flood of sign-ups can no longer use up the daily read allowance. A test asks the database how each statement runs and fails if any scans the table.
- Fixed: the console is one shared scope, so a console message may now only link to the console home page. A game link or join link in a console message is refused (400). Write console texts generically. Sending to one person only is not possible yet: BOSS / owner to decide (see SPEC.md).
- Fixed: if a whole page of 5 or more people is refused by the push services, we now treat it as a setup problem (for example the wrong key pair). Nobody is counted against and nobody is deleted, and the answer says `suspect_config`.
- Fixed: two spellings of the same push address (for example with a hidden tab character) are now one row, and Stop removes them all.
- Fixed: tapping the button again after a game row has ended (but before the hourly clean-up) now gives a live row instead of a row that is about to be deleted. A tap while the row is still live still never extends it.
- Fixed: the daily new-row cap now counts per UTC day (it was a rolling 24 hours). Same number, simpler to count.
- Fixed: the page's list of "Stop" deletes to retry now keeps the newest five, not the oldest five.
- Changed: the note under the button also says that new-game and offer alerts stay until you stop them.
- Changed: the real-browser test no longer races (it waited for the wrong hidden button).
- Docs: how to keep a game longer than 24 hours (`POST /extend`), a note on choosing a random admin key, and the write budget.
- New: database migration `0003_counters.sql` (counter table, two triggers, drops one unused index). No new personal data.

## 0.2.0 (22 Nov 2026)

Fixes everything the two independent audits found on 0.1.0. Still not deployed. No site uses it yet.

- Fixed: nobody can flood the database with fake sign-ups any more. There is now a cap on all rows, a cap per scope (home, console, each game) and a cap on new rows per day. When full, the service says "too many requests" (429) and writes nothing. A new, stricter limit per network applies to sign-ups only.
- Fixed: if a rate-limit setting is missing at deploy time, sign-ups are refused (503) instead of silently going unlimited. Other routes log it and use a small limit. A test checks the three settings are declared in `wrangler.toml`.
- Fixed: rows that the push services keep refusing (400, 401, 403) are now deleted after 3 refusals in a row. A new daily job also deletes rows that have been failing for 30 days, and home / console rows with no success for a year. (The hourly job still deletes game and dead rows.)
- Fixed: a public caller can no longer keep a game's rows for 14 days. Game rows now end within 24 hours at most, and asking again does not extend them. A page may only ask for an earlier end. Keeping a game longer is possible only for the owner through the new admin route `POST /extend` (up to 14 days).
- Fixed: "Stop notifications" is now always shown next to the button, in every state, with no condition. It works even if this browser forgot it had subscribed. If our server cannot be reached, the page remembers the address and tries the delete again on the next visit.
- Fixed: after "Keep notifying me about new games", reloading the game page now shows the right state and Stop.
- Fixed: the "home max 2 a week" rule can no longer be bypassed. A home send now remembers what it said and how far it got. A next page must carry the same message and be the exact next page, and a page can be sent only once. The 2-a-week check and the log entry are one step, so two sends at the same moment cannot both pass.
- Fixed: a page's own site may only save the kind of notification it is for (the home page saves "home", the console saves "console").
- Fixed: two taps at the same moment no longer give an error. Network addresses written the IPv4-in-IPv6 way are limited as the IPv4 address.
- Changed: the privacy link is now required on the button block (nothing is shown without it). The note under the button now also says that Google, Apple, Mozilla or Microsoft carry the message, that game alerts are deleted with the game within 24 hours, and that you can stop any time.
- Changed: notification clicks may only open the exact company hosts, not any sub-address.
- New: database migration `0002_hardening.sql` (adds a failure counter, a created-time index and campaign tracking to the send log). No new personal data.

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
