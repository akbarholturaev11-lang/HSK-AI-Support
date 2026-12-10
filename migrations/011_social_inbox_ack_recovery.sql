-- No message text, recipient ID or provider receipt persisted here.
CREATE TABLE social_inbox_ack_recovery (
 scope TEXT PRIMARY KEY CHECK(length(scope)=64),
 fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
 language TEXT NOT NULL CHECK(language IN ('ru','tg','uz')),
 created_at INTEGER NOT NULL
);
