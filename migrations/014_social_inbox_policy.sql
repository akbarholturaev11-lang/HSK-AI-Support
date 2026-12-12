-- Local release evidence only. No account or usage attested by migration.
CREATE TABLE social_inbox_release_evidence (
 account_id TEXT PRIMARY KEY,
 platform TEXT NOT NULL,
 credential_group TEXT NOT NULL,
 cutover_at INTEGER NOT NULL,
 verified_at INTEGER NOT NULL,
 valid_until INTEGER NOT NULL,
 public_verified INTEGER NOT NULL CHECK(public_verified IN (0,1)),
 private_verified INTEGER NOT NULL CHECK(private_verified IN (0,1)),
 dm_verified INTEGER NOT NULL CHECK(dm_verified IN (0,1)),
 native_disabled INTEGER NOT NULL CHECK(native_disabled IN (0,1)),
 other_senders_coordinated INTEGER NOT NULL CHECK(other_senders_coordinated IN (0,1)),
 optout_complete INTEGER NOT NULL CHECK(optout_complete IN (0,1)),
 evidence_ref TEXT NOT NULL CHECK(length(evidence_ref)>0),
 CHECK(valid_until>verified_at)
);
CREATE TABLE social_inbox_usage_evidence (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 month TEXT NOT NULL,
 sent INTEGER NOT NULL CHECK(sent>=0),
 checked_at INTEGER NOT NULL,
 complete INTEGER NOT NULL CHECK(complete IN (0,1)),
 evidence_ref TEXT NOT NULL CHECK(length(evidence_ref)>0)
);
CREATE TABLE social_inbox_ai_evidence (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 proof_json TEXT NOT NULL,
 evidence_ref TEXT NOT NULL CHECK(length(evidence_ref)>0)
);
CREATE TABLE social_inbox_optout (
 recipient_key TEXT PRIMARY KEY CHECK(length(recipient_key)=64)
);
