-- Additive: short-lived encrypted validated draft on the existing queue, one usage warning per month.
ALTER TABLE social_inbox_pending ADD COLUMN draft_cipher TEXT;
ALTER TABLE social_inbox_pending ADD COLUMN draft_cached_at INTEGER;
ALTER TABLE social_inbox_monthly ADD COLUMN warning_state TEXT CHECK(warning_state IS NULL OR warning_state IN ('reserved','sent','uncertain'));
