-- No player identifiers. One counter per UTC day and event.
CREATE TABLE IF NOT EXISTS sw_web_stats (
 day date NOT NULL,
 event text NOT NULL CHECK (length(event) BETWEEN 1 AND 32),
 total bigint NOT NULL CHECK (total >= 0),
 PRIMARY KEY (day,event)
);
CREATE UNIQUE INDEX IF NOT EXISTS sw_daily_per_account
 ON sw_economy_operations(account_id,(result->>'daily'))
 WHERE result ? 'daily';
INSERT INTO sw_schema_migrations(version) VALUES(7) ON CONFLICT DO NOTHING;
