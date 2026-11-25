// All database access. Only the columns in migrations/0001_init.sql are ever written.

export const MAX_ROWS_PER_ENDPOINT = 10;
// Abuse caps (H1). Each can be changed with a wrangler var; see KNOWLEDGE.md for the D1 write budget behind these numbers.
export const DEFAULT_MAX_ROWS_TOTAL = 20000;
export const DEFAULT_MAX_ROWS_PER_SCOPE = 5000;
export const DEFAULT_MAX_NEW_ROWS_PER_DAY = 5000; // per UTC day
const DAY_MS = 24 * 3600 * 1000;
export const DEFAULT_GAME_TTL_MS = DAY_MS; // owner rule: participant data gone within 24 hours
export const MIN_GAME_TTL_MS = 3600 * 1000;
// A public caller can never keep a game row longer than this. Only the admin route can extend it (M3).
export const MAX_PUBLIC_GAME_TTL_MS = DAY_MS;
export const MAX_ADMIN_GAME_TTL_MS = 14 * DAY_MS;
export const HOME_MAX_PER_WEEK = 2;
// Dead-row clean-up (M2).
export const MAX_CONSECUTIVE_FAILURES = 3; // refusals 400 / 401 / 403 in a row, then the row is dropped
export const STALE_FAILING_MS = 30 * DAY_MS; // failing at least once and no success for this long
export const STALE_ROW_MS = 365 * DAY_MS; // home / console row with no success (or no activity) for this long
const WEEK_MS = 7 * DAY_MS;

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function dayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function endpointHash({ endpoint, site, scopeId }) {
  return sha256Hex(`${endpoint}\n${site}\n${scopeId ?? ''}`);
}

// Game rows get a hard end date. A page may ask for an EARLIER end (the game's data goes away sooner),
// never a later one: a public caller cannot keep a row beyond 24 hours (owner rule). Longer needs the admin route.
export function gameExpiry(requestedMs, nowMs) {
  const wanted = Number.isFinite(requestedMs) ? requestedMs : nowMs + DEFAULT_GAME_TTL_MS;
  return Math.min(Math.max(wanted, nowMs + MIN_GAME_TTL_MS), nowMs + MAX_PUBLIC_GAME_TTL_MS);
}

export async function upsertSubscription(db, { endpoint, p256dh, auth, site, scopeId, expiresAt }, nowMs, caps = {}) {
  const maxTotal = caps.maxTotal ?? DEFAULT_MAX_ROWS_TOTAL;
  const maxScope = caps.maxScope ?? DEFAULT_MAX_ROWS_PER_SCOPE;
  const maxNewPerDay = caps.maxNewPerDay ?? DEFAULT_MAX_NEW_ROWS_PER_DAY;
  const hash = await endpointHash({ endpoint, site, scopeId });
  const refresh = async () => {
    // Same browser, same scope: refresh keys, bring it back to active. Idempotent.
    // A live end time is NOT touched: asking again must never extend a game row (M3).
    // A row whose end time has already passed (waiting for the hourly clean-up) is a fresh tap, so it starts a new window.
    const r = await db
      .prepare(
        "UPDATE push_subscription SET p256dh = ?, auth = ?, status = 'active', fail_count = 0, expires_at = CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN ? ELSE expires_at END WHERE endpoint_hash = ?",
      )
      .bind(p256dh, auth, nowMs, expiresAt, hash)
      .run();
    return (r?.meta?.changes ?? 0) > 0;
  };
  if (await refresh()) return { created: false };

  // Every check below is a lookup by key. None of them scans the table (audit 2, M1).
  const perEndpoint = await db.prepare('SELECT COUNT(*) AS n FROM push_subscription WHERE endpoint = ?').bind(endpoint).first();
  if (perEndpoint && perEndpoint.n >= MAX_ROWS_PER_ENDPOINT) return { created: false, full: 'endpoint' };
  // Caps that need no network address (we never store one): total, per scope, new rows today (UTC day).
  const kScope = `scope:${site}:${scopeId ?? ''}`;
  const kDay = `day:${dayKey(nowMs)}`;
  const counted = await db.prepare('SELECT k, n FROM push_counter WHERE k IN (?, ?, ?)').bind('total', kScope, kDay).all();
  const n = Object.fromEntries((counted?.results ?? []).map((r) => [r.k, r.n]));
  if ((n.total ?? 0) >= maxTotal) return { created: false, full: 'total' };
  if ((n[kScope] ?? 0) >= maxScope) return { created: false, full: 'scope' };
  if ((n[kDay] ?? 0) >= maxNewPerDay) return { created: false, full: 'daily' };

  // INSERT OR IGNORE: two taps at the same moment must not turn into a 500 (L2).
  const ins = await db
    .prepare(
      'INSERT OR IGNORE INTO push_subscription (endpoint_hash, endpoint, p256dh, auth, site, scope_id, created_at, last_ok_at, expires_at, status, fail_count) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, \'active\', 0)',
    )
    .bind(hash, endpoint, p256dh, auth, site, scopeId, nowMs, expiresAt)
    .run();
  if ((ins?.meta?.changes ?? 0) === 0) await refresh();
  return { created: (ins?.meta?.changes ?? 0) > 0 };
}

// Admin only: move a game's end time. Never beyond 14 days from now, never into the past.
export async function extendGameScope(db, gameId, requestedMs, nowMs) {
  const expiresAt = Math.min(Math.max(requestedMs, nowMs + MIN_GAME_TTL_MS), nowMs + MAX_ADMIN_GAME_TTL_MS);
  const res = await db.prepare("UPDATE push_subscription SET expires_at = ? WHERE site = 'game' AND scope_id = ?").bind(expiresAt, gameId).run();
  return { changed: res?.meta?.changes ?? 0, expiresAt };
}

// scope given: delete that one row. scope omitted: delete every row of this browser address.
export async function deleteSubscription(db, { endpoint, site, scopeId, all }) {
  let res;
  if (all) {
    res = await db.prepare('DELETE FROM push_subscription WHERE endpoint = ?').bind(endpoint).run();
  } else {
    const hash = await endpointHash({ endpoint, site, scopeId });
    res = await db.prepare('DELETE FROM push_subscription WHERE endpoint_hash = ?').bind(hash).run();
  }
  return res?.meta?.changes ?? 0;
}

export async function deleteGameScope(db, gameId) {
  const res = await db.prepare("DELETE FROM push_subscription WHERE site = 'game' AND scope_id = ?").bind(gameId).run();
  return res?.meta?.changes ?? 0;
}

const LIVE = "status = 'active' AND (expires_at IS NULL OR expires_at > ?)";

export async function countLive(db, { site, scopeId }, nowMs) {
  const r = await db
    .prepare(`SELECT COUNT(*) AS n FROM push_subscription WHERE site = ? AND scope_id IS ? AND ${LIVE}`)
    .bind(site, scopeId, nowMs)
    .first();
  return r?.n ?? 0;
}

export async function selectPage(db, { site, scopeId, afterId, limit }, nowMs) {
  const r = await db
    .prepare(
      `SELECT id, endpoint, p256dh, auth FROM push_subscription WHERE site = ? AND scope_id IS ? AND ${LIVE} AND id > ? ORDER BY id LIMIT ?`,
    )
    .bind(site, scopeId, nowMs, afterId, limit)
    .all();
  return r?.results ?? [];
}

const inList = (ids) => ids.map(() => '?').join(',');

export async function markResults(db, { okIds, goneIds, refusedIds = [] }, nowMs) {
  const stmts = [];
  if (okIds.length) stmts.push(db.prepare(`UPDATE push_subscription SET last_ok_at = ?, fail_count = 0 WHERE id IN (${inList(okIds)})`).bind(nowMs, ...okIds));
  if (goneIds.length) stmts.push(db.prepare(`UPDATE push_subscription SET status = 'gone' WHERE id IN (${inList(goneIds)})`).bind(...goneIds));
  // M2: the push service refused with 400 / 401 / 403. Count it; after MAX_CONSECUTIVE_FAILURES in a row the row is dead.
  if (refusedIds.length) {
    stmts.push(
      db
        .prepare(
          `UPDATE push_subscription SET fail_count = fail_count + 1, status = CASE WHEN fail_count + 1 >= ? THEN 'gone' ELSE status END WHERE id IN (${inList(refusedIds)})`,
        )
        .bind(MAX_CONSECUTIVE_FAILURES, ...refusedIds),
    );
  }
  if (stmts.length) await db.batch(stmts);
}

// Hourly job. Deletes dead rows (404 / 410, or refused too often) and game rows past their end time.
export async function purge(db, nowMs) {
  const gone = await db.prepare("DELETE FROM push_subscription WHERE status = 'gone'").run();
  const expired = await db.prepare('DELETE FROM push_subscription WHERE expires_at IS NOT NULL AND expires_at <= ?').bind(nowMs).run();
  await db.prepare('DELETE FROM push_send_log WHERE sent_at < ?').bind(nowMs - 30 * DAY_MS).run();
  await db.prepare("DELETE FROM push_counter WHERE k LIKE 'day:%' AND k < ?").bind(`day:${dayKey(nowMs - 2 * DAY_MS)}`).run();
  return { gone: gone?.meta?.changes ?? 0, expired: expired?.meta?.changes ?? 0 };
}

// Daily job (H1, M2). Rows that have been failing and have not worked for 30 days, and home / console rows with no
// success for a year. Game rows are handled by their end time.
export async function purgeStale(db, nowMs) {
  const failing = await db
    .prepare('DELETE FROM push_subscription WHERE fail_count > 0 AND COALESCE(last_ok_at, created_at) < ?')
    .bind(nowMs - STALE_FAILING_MS)
    .run();
  const old = await db
    .prepare("DELETE FROM push_subscription WHERE site <> 'game' AND COALESCE(last_ok_at, created_at) < ?")
    .bind(nowMs - STALE_ROW_MS)
    .run();
  return { failing: failing?.meta?.changes ?? 0, old: old?.meta?.changes ?? 0 };
}

// ---- home announcements: at most 2 per rolling 7 days ----

export async function homeSendsThisWeek(db, nowMs) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM push_send_log WHERE scope = 'home' AND sent_at > ?").bind(nowMs - WEEK_MS).first();
  return r?.n ?? 0;
}

// Starts a home campaign. One statement, so two calls at the same moment cannot both pass the cap.
// Returns the campaign id, or null when 2 announcements already went out in the last 7 days.
export async function startHomeCampaign(db, { scope, kind, contentHash, nextAfterId }, nowMs) {
  const r = await db
    .prepare(
      `INSERT INTO push_send_log (scope, kind, sent_at, content_hash, next_after_id, done)
       SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM push_send_log WHERE scope = 'home' AND sent_at > ?) < ?`,
    )
    .bind(scope, kind, nowMs, contentHash, nextAfterId ?? 0, nextAfterId === null ? 1 : 0, nowMs - WEEK_MS, HOME_MAX_PER_WEEK)
    .run();
  if ((r?.meta?.changes ?? 0) === 0) return null;
  return r.meta.last_row_id;
}

// A later page of a home campaign must be the same message and the exact next page. Moves the mark forward
// BEFORE sending, so a page can be sent at most once (a retried page is refused, not repeated).
// Returns true when this call owns that page.
export async function claimCampaignPage(db, { id, scope, contentHash, afterId, nextAfterId }, nowMs) {
  const r = await db
    .prepare(
      'UPDATE push_send_log SET next_after_id = ?, done = ? WHERE id = ? AND scope = ? AND content_hash = ? AND done = 0 AND next_after_id = ? AND sent_at > ?',
    )
    .bind(nextAfterId ?? afterId, nextAfterId === null ? 1 : 0, id, scope, contentHash, afterId, nowMs - DAY_MS)
    .run();
  return (r?.meta?.changes ?? 0) > 0;
}
