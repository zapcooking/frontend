-- Cook+ reminders already tried, one row per account and end date
-- (src/lib/membershipReminders.server.ts). A row means "don't send this one again".
CREATE TABLE membership_reminders (
  -- A hash of the account and its end date, so the table names no member.
  id TEXT PRIMARY KEY,
  tried_at INTEGER NOT NULL,
  -- When the row can go: well after the membership's end date.
  expires_at INTEGER NOT NULL
);
