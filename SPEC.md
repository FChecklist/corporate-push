# Notify-me push notifications: decision and spec (owner order 22 Nov 2026, ~11:30 IST)

## Owner order (his words)
"Yes, notify me when game begins" button on home.corporatetambola.com, console.corporatetambola.com and every unique game link. When a visitor taps it and allows it, the browser is saved for notifications; we send from a small Cloudflare service. Keep it with us. No name, no e-mail, no mobile collected.

## BOSS decisions (owner said BOSS decides)
| Point | Decision | Why |
|---|---|---|
| Button wording | Game link: "Yes, notify me when this game begins". Console: "Yes, notify me when my game begins". Home: "Yes, notify me about new games and offers". | Owner's wording, adapted to what each page can truthfully promise. |
| What is saved | Only the browser's push address and its two keys, the site (home / console / game), the game id (game links only), created time, last success time. No name, e-mail, phone, IP or cookie id. | Matches the order. |
| Is it "private data"? | Treat it as personal data (a device-level identifier). Privacy pages say: "a browser address, not your name, e-mail or phone". Never say "not personal data". | A stable per-device identifier can single out a person; saying otherwise would be a false statement on a public page. |
| Consent | Only after the visitor taps the button AND allows the browser prompt. Never asked on page load. | Browsers block auto-prompts; consent must be a clear action. |
| Keep "forever" | Home and console: kept until the person turns it off, or the browser says it is gone (410/404, then deleted). Game links: tied to that game and deleted with the game's data (owner rule: participant information gone within 24 hours). After the game, the page offers "Keep notifying me about new games"; one more tap moves it to home scope and keeps it. | Keeps the owner's rule and his wish: the person decides to keep. |
| Withdrawal | "Stop notifications" button on every page that shows the opt-in, and through the browser's own settings. One tap, deletes the row. | Must be as easy as giving it. |
| Sending | Only: game begins (game scope), new games or offers (home scope, owner-triggered, max 2 a week). No marketing from game or console scope. | Purpose limit. |
| iPhone | Works only after "Add to Home Screen" (iOS 16.4+). The button says so on iPhone. | Apple rule. |

## Build parts
1. Service (new repo FChecklist/corporate-push, Cloudflare Worker + D1, free plan): POST /subscribe, POST /unsubscribe, GET /vapid-public, POST /send (admin key; scope home | console | game:<id>), daily purge of expired or dead subscriptions. VAPID keys are Worker secrets (never in code, never printed). Origin allow-list, rate limit per network, body size limit.
2. Client file `push-optin.js` + small CSS, same in all sites; uses each site's existing service worker (add a `push` and `notificationclick` handler).
3. Integration per product (home, console, each game): after P1 deploys land (13:15 IST), one writer per repo, two audits each.
4. Privacy page wording on every site + KNOWLEDGE.md + version bump + CHANGELOG in the same PR (mandatory).

## Out of scope now
Ad pixels (Meta, Google, LinkedIn) need their own consent choice and pixel ids from the owner. Not part of this.

## Rules kept in code (0.2.0, after the audits)
- Stored: only the push address, its two keys, site (home / console / game), game id, timestamps. Plus operational fields that are not about the person: `endpoint_hash`, `expires_at`, `status`, `fail_count`. No name, e-mail, phone, IP or cookie id.
- Consent: only after the visitor taps the button AND allows the browser prompt. Never on page load. The permission request is the first action in the tap.
- VAPID keys and the admin key are Worker secrets only. Never in code, config, tests, logs or chat.
- Game rows end within 24 hours. Only the owner / admin route can extend (max 14 days).
- "Stop notifications" is shown on every page that shows the opt-in, always, and retries if our server was unreachable.
- Abuse limits: row caps (total, per scope, new per day), a stricter per-network limit on sign-ups that fails closed, push address must be https on a known push service, small request bodies, a daily clean-up of stale rows.

## Console (0.2.1: safe default, BOSS / owner to confirm)
- The console scope is one shared scope: every console browser gets every console message. The service therefore accepts a console message only with the console home page as its link, and the text must stay generic (no game name, no join link). Reason: a unique game link sent to every console visitor would hand a join link to strangers, and the wording "my game" would be false for all but one person.
- Not built: sending to one person only. That needs a per-person key chosen by the console page (a random id, not an identity) and a new column. Decide before any console page ships; until then the console button promises less than its wording ("my game") suggests.
