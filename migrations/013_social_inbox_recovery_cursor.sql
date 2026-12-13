-- Independent account/channel checkpoints; encrypted opaque provider cursors.
CREATE TABLE social_inbox_recovery_cursor (
 account_id TEXT NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('comments','dm')),
 state_cipher TEXT NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY(account_id,channel)
);
