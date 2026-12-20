-- Bought Cheffy photo-review credits, one row each (src/lib/noteReviewCredits.server.ts).
-- A draft holds one credit, then uses it up or gives it back.
CREATE TABLE note_review_credits (
  -- The paid invoice, so one payment can only ever add one credit.
  id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  hold TEXT,
  held_until INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER
);
CREATE INDEX idx_note_review_credits_unused ON note_review_credits (pubkey) WHERE used_at IS NULL;
