-- Isolated operator alert metadata; no customer text, identifiers or Telegram message body.
CREATE TABLE social_inbox_operator_alerts (
 id TEXT PRIMARY KEY CHECK(length(id)=64),
 category TEXT NOT NULL CHECK(category IN ('price-objection','technical-issue','private-payment-account')),
 day TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('reserved','sent','uncertain'))
);
CREATE INDEX social_inbox_operator_alert_day ON social_inbox_operator_alerts(day);
