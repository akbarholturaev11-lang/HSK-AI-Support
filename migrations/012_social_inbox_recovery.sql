-- Explicit per-account recovery cutover; no accounts enabled by migration.
ALTER TABLE social_inbox_account_control ADD COLUMN recovery_after_at INTEGER;
