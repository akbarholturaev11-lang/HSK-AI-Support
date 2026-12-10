-- Isolated daily reservation count; no raw messages, no automatic budget enablement.
CREATE TABLE social_inbox_ai_budget (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL CHECK(calls>=0),
  reserved_neurons INTEGER NOT NULL CHECK(reserved_neurons>=0)
);
CREATE TABLE social_inbox_ai_attempts (
  id TEXT PRIMARY KEY CHECK(length(id)=64),
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
