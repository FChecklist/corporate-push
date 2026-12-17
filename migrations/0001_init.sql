-- corporate-push 0001: the only things we store about a browser.
-- NO name, e-mail, phone, IP address or cookie id column. Ever.
-- A push address is a device-level identifier: treat the whole table as personal data.

CREATE TABLE push_subscription (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  -- SHA-256 (hex) of: endpoint + "\n" + site + "\n" + scope_id.
  -- One browser may follow several scopes (for example two games on the same
  -- game site share one push address), so the hash includes the scope.
  endpoint_hash TEXT    NOT NULL UNIQUE,
  endpoint      TEXT    NOT NULL,            -- the browser's push address
  p256dh        TEXT    NOT NULL,            -- browser public key (base64url)
  auth          TEXT    NOT NULL,            -- browser auth secret (base64url)
  site          TEXT    NOT NULL CHECK (site IN ('home', 'console', 'game')),
  scope_id      TEXT,                        -- game id, only for site = 'game'
  created_at    INTEGER NOT NULL,            -- epoch milliseconds
  last_ok_at    INTEGER,                     -- last time the push service accepted a send
  expires_at    INTEGER,                     -- game rows only: deleted after this time
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'gone')),
  -- Game rows must name a game and must expire. Home and console rows have neither.
  CHECK (
    (site = 'game' AND scope_id IS NOT NULL AND expires_at IS NOT NULL) OR
    (site <> 'game' AND scope_id IS NULL AND expires_at IS NULL)
  )
);

CREATE INDEX idx_push_scope    ON push_subscription (site, scope_id, status, id);
CREATE INDEX idx_push_endpoint ON push_subscription (endpoint);
CREATE INDEX idx_push_expires  ON push_subscription (expires_at) WHERE expires_at IS NOT NULL;

-- Keeps the "home: at most 2 announcements a week" rule. No personal data.
CREATE TABLE push_send_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  scope   TEXT    NOT NULL,
  kind    TEXT    NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX idx_push_send_log_scope ON push_send_log (scope, sent_at);
