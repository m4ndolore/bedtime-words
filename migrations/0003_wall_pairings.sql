-- A family's kitchen wall paired with their phone. The wall creates a pairing and shows a
-- 6-character code; the phone claims it with that code and then sends the set's text.
-- Only SHA-256 hashes of the code and both tokens are stored. `code_hash` is cleared once the
-- code is claimed. Unclaimed pairings are deleted by the daily cron after the code expires;
-- claimed ones stay until the wall or the phone disconnects.
CREATE TABLE wall_pairings (
  id TEXT PRIMARY KEY,
  code_hash TEXT UNIQUE,
  code_expires_at TEXT NOT NULL,
  wall_token_hash TEXT NOT NULL UNIQUE,
  phone_token_hash TEXT UNIQUE,
  set_json TEXT CHECK (set_json IS NULL OR length(set_json) <= 262144),
  updated_at TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT
);
