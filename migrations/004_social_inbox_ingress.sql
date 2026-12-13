-- Additive isolated ingress metadata. No raw payload, customer ID, message text or media.
-- Separate from outbound action reservations. No automatically scheduled processing.
CREATE TABLE social_inbox_pending (
  event_key TEXT PRIMARY KEY CHECK(length(event_key)=64),
  account_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('comment.received','message.received','message.sent')),
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','leased','done','review')),
  available_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  lease_token TEXT,
  lease_until INTEGER
);
CREATE INDEX social_inbox_pending_due ON social_inbox_pending(status,available_at,lease_until);
CREATE INDEX social_inbox_pending_received ON social_inbox_pending(received_at);
