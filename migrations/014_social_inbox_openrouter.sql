-- Local reserve count for the free router. No user messages or credentials.
CREATE TABLE social_inbox_openrouter_attempts (
 id TEXT PRIMARY KEY CHECK(length(id)=64),
 day TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE INDEX social_inbox_openrouter_day ON social_inbox_openrouter_attempts(day,created_at);
