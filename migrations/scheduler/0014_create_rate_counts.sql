-- Per-visitor request counts (src/lib/rateCounter.server.ts).
-- A visitor is only ever stored as a hash made with that day's salt. Rows from
-- earlier days, salts included, are deleted as new requests come in.
CREATE TABLE rate_counts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_rate_counts_expires_at ON rate_counts (expires_at);

CREATE TABLE rate_salts (
  day TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
