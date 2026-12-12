-- Additive, read-only reconciliation of provider-accepted ambiguous sends.
-- Encrypted payloads expire after one hour; no raw customer text.
CREATE TABLE social_inbox_receipt_recheck (
 id TEXT PRIMARY KEY CHECK(length(id)=64),
 attempt TEXT NOT NULL,
 account_id TEXT NOT NULL,
 due_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 cipher TEXT NOT NULL
);
CREATE INDEX social_inbox_receipt_recheck_due ON social_inbox_receipt_recheck(due_at,expires_at);
ALTER TABLE social_inbox_feedback ADD COLUMN diagnostic_reason TEXT;
