-- Isolated private control metadata, never store message bodies or recipient identifiers.
CREATE TABLE social_inbox_thread_control (
 thread_key TEXT PRIMARY KEY CHECK(length(thread_key)=64),
 paused INTEGER NOT NULL CHECK(paused IN (0,1)),
 changed_at INTEGER NOT NULL,
 reason TEXT NOT NULL CHECK(reason IN ('human','operator-pause','operator-resume'))
);
