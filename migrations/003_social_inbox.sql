-- Isolated Social Inbox state; never applied automatically. Default paused.
CREATE TABLE social_inbox_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  paused INTEGER NOT NULL CHECK(paused IN (0,1))
);
INSERT INTO social_inbox_control VALUES(1,1);
CREATE TABLE social_inbox_monthly (
  month TEXT PRIMARY KEY,
  reservations INTEGER NOT NULL CHECK(reservations>=0)
);
CREATE TABLE social_inbox_events (
  id TEXT PRIMARY KEY CHECK(length(id)=64),
  scope TEXT NOT NULL CHECK(length(scope)=64),
  action TEXT NOT NULL CHECK(action IN ('comment-private','comment-public','conversation-reply','conversation-reminder')),
  status TEXT NOT NULL CHECK(status IN ('reserved','uncertain','verified-sent','definitive-not-sent')),
  attempt TEXT NOT NULL,
  month TEXT NOT NULL,
  reserved_at INTEGER NOT NULL,
  receipt_digest TEXT CHECK(receipt_digest IS NULL OR length(receipt_digest)=64),
  UNIQUE(scope,action)
);
CREATE TRIGGER social_inbox_count_reservation
AFTER INSERT ON social_inbox_events WHEN NEW.action != 'comment-public'
BEGIN
  INSERT INTO social_inbox_monthly(month,reservations) VALUES(NEW.month,1)
  ON CONFLICT(month) DO UPDATE SET reservations=reservations+1;
END;
