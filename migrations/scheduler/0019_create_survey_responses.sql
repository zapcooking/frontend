-- Answers to a survey on /support/survey (src/lib/survey/). Private: only admins
-- read them, at /admin/survey. Never logged and never published to Nostr.
-- Deleted with the account, and within 90 days after the survey closes.
CREATE TABLE survey_responses (
  survey_id TEXT NOT NULL,       -- SURVEY_ID in src/lib/survey/questions.ts
  pubkey TEXT NOT NULL,          -- lowercase hex, the NIP-98 signer
  answers TEXT NOT NULL,         -- JSON object: question id -> text, or the chosen option's id
  call_ok INTEGER NOT NULL CHECK (call_ok IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'paid', 'declined')),
  created_at INTEGER NOT NULL,   -- unix seconds
  updated_at INTEGER NOT NULL,   -- unix seconds
  PRIMARY KEY (survey_id, pubkey)
);
-- Account deletion removes every survey's answers for one account.
CREATE INDEX idx_survey_responses_pubkey ON survey_responses (pubkey);
