-- corporate-push 0003: row counters, so the sign-up caps cost a few key lookups, not a table scan (audit 2, M1).
-- Still NO name, e-mail, phone, IP address or cookie id. A counter holds only a label and a number.
--
-- Labels:  'total'  |  'scope:<site>:<game id or empty>'  |  'day:<UTC date>'  (new rows that day)
-- The database keeps them right by itself (triggers), so no delete path can forget to count.

CREATE TABLE push_counter (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL
) WITHOUT ROWID;

-- Start from what is already there.
INSERT INTO push_counter (k, n) SELECT 'total', COUNT(*) FROM push_subscription;
INSERT INTO push_counter (k, n)
  SELECT 'scope:' || site || ':' || COALESCE(scope_id, ''), COUNT(*) FROM push_subscription GROUP BY site, scope_id;
INSERT INTO push_counter (k, n)
  SELECT 'day:' || strftime('%Y-%m-%d', created_at / 1000, 'unixepoch'), COUNT(*)
  FROM push_subscription GROUP BY strftime('%Y-%m-%d', created_at / 1000, 'unixepoch');

CREATE TRIGGER push_counter_after_insert AFTER INSERT ON push_subscription
BEGIN
  INSERT INTO push_counter (k, n) VALUES ('total', 1)
    ON CONFLICT (k) DO UPDATE SET n = n + 1;
  INSERT INTO push_counter (k, n) VALUES ('scope:' || NEW.site || ':' || COALESCE(NEW.scope_id, ''), 1)
    ON CONFLICT (k) DO UPDATE SET n = n + 1;
  INSERT INTO push_counter (k, n) VALUES ('day:' || strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch'), 1)
    ON CONFLICT (k) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER push_counter_after_delete AFTER DELETE ON push_subscription
BEGIN
  UPDATE push_counter SET n = n - 1 WHERE k = 'total';
  UPDATE push_counter SET n = n - 1 WHERE k = 'scope:' || OLD.site || ':' || COALESCE(OLD.scope_id, '');
  DELETE FROM push_counter WHERE k = 'scope:' || OLD.site || ':' || COALESCE(OLD.scope_id, '') AND n <= 0;
END;

-- Its only reader was the old "new rows in 24 hours" count. Fewer indexes = fewer writes per sign-up and per delete.
DROP INDEX idx_push_created;
