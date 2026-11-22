-- corporate-push 0002: abuse limits, dead-row clean-up, safe home campaigns.
-- Still NO name, e-mail, phone, IP address or cookie id column. Ever.

-- Counts consecutive refusals (400 / 401 / 403) from the push service. Reset on success.
ALTER TABLE push_subscription ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;

-- For the "new rows today" cap and the stale-row clean-up.
CREATE INDEX idx_push_created ON push_subscription (created_at);

-- A home send is one campaign. We remember what it said (a fingerprint, not the text)
-- and how far it has got, so a later page cannot carry different text and a page cannot be re-sent.
ALTER TABLE push_send_log ADD COLUMN content_hash TEXT;
ALTER TABLE push_send_log ADD COLUMN next_after_id INTEGER NOT NULL DEFAULT 0; -- the only after_id the next page may use
ALTER TABLE push_send_log ADD COLUMN done INTEGER NOT NULL DEFAULT 0;          -- 1 = last page already sent
