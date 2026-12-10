-- Staged private aggregate read diagnostics only.
CREATE TABLE social_inbox_read_guard (
 credential_group TEXT PRIMARY KEY, lease_token TEXT NOT NULL, until_at INTEGER NOT NULL
);
CREATE TABLE social_inbox_read_health (
 account_id TEXT NOT NULL, channel TEXT NOT NULL CHECK(channel IN ('comments','dm')),
 checked_at INTEGER NOT NULL, status TEXT NOT NULL, requests INTEGER NOT NULL,
 candidate INTEGER NOT NULL, answered INTEGER NOT NULL, unknown_count INTEGER NOT NULL,
 PRIMARY KEY(account_id,channel)
);
