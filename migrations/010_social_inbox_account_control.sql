-- No routes enabled by migration. Missing row means paused.
CREATE TABLE social_inbox_account_control (
 account_id TEXT PRIMARY KEY,
 paused INTEGER NOT NULL CHECK(paused IN (0,1)),
 changed_at INTEGER NOT NULL
);
