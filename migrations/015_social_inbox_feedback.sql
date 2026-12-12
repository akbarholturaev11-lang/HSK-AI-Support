-- Deduplicated observed inbound events, minimal categorical metadata only.
CREATE TABLE social_inbox_feedback (
 event_key TEXT PRIMARY KEY CHECK(length(event_key)=64),
 scope TEXT NOT NULL CHECK(length(scope)=64),
 platform TEXT NOT NULL CHECK(platform IN ('instagram','facebook','tiktok','threads','youtube')),
 language TEXT NOT NULL CHECK(language IN ('ru','tg','uz')),
 channel TEXT NOT NULL CHECK(channel IN ('comment','dm')),
 received_at INTEGER NOT NULL,
 topic TEXT NOT NULL,
 eligible INTEGER NOT NULL CHECK(eligible IN (0,1)),
 observed_at INTEGER NOT NULL,
 outcome TEXT NOT NULL
);
CREATE INDEX social_inbox_feedback_received ON social_inbox_feedback(received_at);
