// All database access. Only the columns in migrations/0001_init.sql are ever written.

export const MAX_ROWS_PER_ENDPOINT = 10;
export const DEFAULT_GAME_TTL_MS = 24 * 3600 * 1000; // owner rule: participant data gone within 24 hours
export const MIN_GAME_TTL_MS = 3600 * 1000;
export const MAX_GAME_TTL_MS = 14 * 24 * 3600 * 1000;
export const HOME_MAX_PER_WEEK = 2;
const WEEK_MS = 7 * 24 * 3600 * 1000;

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function endpointHash({ endpoint, site, scopeId }) {
  return sha256Hex(`${endpoint}\n${site}\n${scopeId ?? ''}`);
}

// Game rows get a hard end date. The page may say when the game's data goes away; we clamp it.
export function gameExpiry(requestedMs, nowMs) {
  const wanted = Number.isFinite(requestedMs) ? requestedMs : nowMs + DEFAULT_GAME_TTL_MS;
  return Math.min(Math.max(wanted, nowMs + MIN_GAME_TTL_MS), nowMs + MAX_GAME_TTL_MS);
}

export async function upsertSubscription(db, { endpoint, p256dh, auth, site, scopeId, expiresAt }, nowMs) {
  const hash = await endpointHash({ endpoint, site, scopeId });
  const existing = await db.prepare('SELECT id FROM push_subscription WHERE endpoint_hash = ?').bind(hash).first();
  if (existing) {
    // Same browser, same scope: refresh keys, bring it back to active. Idempotent.
    await db
      .prepare("UPDATE push_subscription SET p256dh = ?, auth = ?, status = 'active', expires_at = ? WHERE id = ?")
      .bind(p256dh, auth, expiresAt, existing.id)
      .run();
    return { created: false };
  }
  const count = await db.prepare('SELECT COUNT(*) AS n FROM push_subscription WHERE endpoint = ?').bind(endpoint).first();
  if (count && count.n >= MAX_ROWS_PER_ENDPOINT) return { created: false, full: true };
  await db
    .prepare(
      'INSERT INTO push_subscription (endpoint_hash, endpoint, p256dh, auth, site, scope_id, created_at, last_ok_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, \'active\')',
    )
    .bind(hash, endpoint, p256dh, auth, site, scopeId, nowMs, expiresAt)
    .run();
  return { created: true };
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

export async function markResults(db, { okIds, goneIds }, nowMs) {
  const stmts = [];
  if (okIds.length) stmts.push(db.prepare(`UPDATE push_subscription SET last_ok_at = ? WHERE id IN (${inList(okIds)})`).bind(nowMs, ...okIds));
  if (goneIds.length) stmts.push(db.prepare(`UPDATE push_subscription SET status = 'gone' WHERE id IN (${inList(goneIds)})`).bind(...goneIds));
  if (stmts.length) await db.batch(stmts);
}

// Hourly job. Deletes dead rows (404/410) and game rows past their end time.
export async function purge(db, nowMs) {
  const gone = await db.prepare("DELETE FROM push_subscription WHERE status = 'gone'").run();
  const expired = await db.prepare('DELETE FROM push_subscription WHERE expires_at IS NOT NULL AND expires_at <= ?').bind(nowMs).run();
  await db.prepare('DELETE FROM push_send_log WHERE sent_at < ?').bind(nowMs - 30 * 24 * 3600 * 1000).run();
  return { gone: gone?.meta?.changes ?? 0, expired: expired?.meta?.changes ?? 0 };
}

// ---- home announcements: at most 2 per rolling 7 days ----

export async function homeSendsThisWeek(db, nowMs) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM push_send_log WHERE scope = 'home' AND sent_at > ?").bind(nowMs - WEEK_MS).first();
  return r?.n ?? 0;
}

export async function logSend(db, scope, kind, nowMs) {
  const r = await db.prepare('INSERT INTO push_send_log (scope, kind, sent_at) VALUES (?, ?, ?)').bind(scope, kind, nowMs).run();
  return r?.meta?.last_row_id;
}

export async function campaignExists(db, id, scope, nowMs) {
  const r = await db
    .prepare('SELECT id FROM push_send_log WHERE id = ? AND scope = ? AND sent_at > ?')
    .bind(id, scope, nowMs - 24 * 3600 * 1000)
    .first();
  return !!r;
}
