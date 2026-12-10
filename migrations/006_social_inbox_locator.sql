-- Private encrypted routing pointers only. No customer text, profile or media.
ALTER TABLE social_inbox_pending ADD COLUMN locator_cipher TEXT;
