-- Multiple independently signed native replicas share one product owner
-- fence. The product service is authoritative for membership and revisions;
-- this directory retains an exact key for signed recovery and status only.
CREATE TABLE icloud_hosted_replica_keys (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('migration','add','replace')),
  legacy_intent_id TEXT CHECK ((operation='migration')=(legacy_intent_id IS NOT NULL)),
  state TEXT NOT NULL CHECK (state IN ('pending','registered','revoked')),
  epoch TEXT,
  expected_native_revision INTEGER,
  replaced_device_id TEXT,
  erase_digest TEXT,
  erase_revision INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (product,device_id),
  FOREIGN KEY (product,subject) REFERENCES icloud_hosted_authorities(product,subject)
);

CREATE INDEX icloud_hosted_replica_owner ON icloud_hosted_replica_keys(product,subject,state);

CREATE TABLE icloud_hosted_replica_tickets (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('migration','add','replace')),
  legacy_intent_id TEXT CHECK ((operation='migration')=(legacy_intent_id IS NOT NULL)),
  epoch TEXT CHECK ((operation='migration')=(epoch IS NULL)),
  replaced_device_id TEXT CHECK ((operation='replace')=(replaced_device_id IS NOT NULL)),
  ticket_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  device_id TEXT,
  public_key TEXT,
  challenge TEXT,
  claim_id TEXT,
  PRIMARY KEY (product,subject),
  UNIQUE (product,ticket_hash)
);

CREATE TRIGGER icloud_replica_ticket_disconnect
AFTER DELETE ON icloud_sessions
BEGIN
  DELETE FROM icloud_hosted_replica_tickets WHERE product=OLD.product AND subject=OLD.subject AND operation='migration';
END;

-- Retain cancelled/expired/superseded legacy reservations until a bounded
-- private discard acknowledgement. An admitted replica owns its exact intent
-- and must never be discarded by ticket cleanup.
CREATE TABLE icloud_hosted_replica_discarded (
  product TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  PRIMARY KEY(product,intent_id)
);
CREATE TRIGGER icloud_replica_ticket_discard_delete
AFTER DELETE ON icloud_hosted_replica_tickets
WHEN OLD.legacy_intent_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM icloud_hosted_replica_keys WHERE product=OLD.product AND legacy_intent_id=OLD.legacy_intent_id)
BEGIN
  INSERT OR IGNORE INTO icloud_hosted_replica_discarded(product,intent_id,subject,queued_at)
  VALUES(OLD.product,OLD.legacy_intent_id,OLD.subject,OLD.expires_at);
END;
CREATE TRIGGER icloud_replica_ticket_discard_superseded
AFTER UPDATE OF legacy_intent_id ON icloud_hosted_replica_tickets
WHEN OLD.legacy_intent_id IS NOT NULL AND OLD.legacy_intent_id IS NOT NEW.legacy_intent_id AND NOT EXISTS(
  SELECT 1 FROM icloud_hosted_replica_keys WHERE product=OLD.product AND legacy_intent_id=OLD.legacy_intent_id)
BEGIN
  INSERT OR IGNORE INTO icloud_hosted_replica_discarded(product,intent_id,subject,queued_at)
  VALUES(OLD.product,OLD.legacy_intent_id,OLD.subject,OLD.expires_at);
END;
