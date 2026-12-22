-- The authority fence is independent from the revocable iCloud session.
-- A stale Worker version must not recreate an iCloud session after cutover.
CREATE TABLE icloud_hosted_authorities (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('preparing', 'hosted', 'aborted')),
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  epoch TEXT,
  native_revision INTEGER,
  pending_device_id TEXT,
  pending_public_key TEXT,
  pending_native_revision INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (product, subject),
  UNIQUE (product, apple_owner),
  UNIQUE (product, device_id),
  UNIQUE (product, pending_device_id)
);

CREATE TRIGGER icloud_hosted_session_insert
BEFORE INSERT ON icloud_sessions
WHEN EXISTS (
  SELECT 1 FROM icloud_hosted_authorities h
  WHERE h.product=NEW.product AND (h.subject=NEW.subject OR h.apple_owner=NEW.apple_owner)
    AND (h.state!='aborted' OR h.subject!=NEW.subject OR h.apple_owner!=NEW.apple_owner)
)
BEGIN
  SELECT RAISE(ABORT, 'hosted authority fenced');
END;

CREATE TRIGGER icloud_hosted_session_update
BEFORE UPDATE OF product,subject,apple_owner ON icloud_sessions
WHEN EXISTS (
  SELECT 1 FROM icloud_hosted_authorities h
  WHERE h.product=NEW.product AND (h.subject=NEW.subject OR h.apple_owner=NEW.apple_owner)
    AND (h.state!='aborted' OR h.subject!=NEW.subject OR h.apple_owner!=NEW.apple_owner)
)
BEGIN
  SELECT RAISE(ABORT, 'hosted authority fenced');
END;

CREATE TABLE icloud_hosted_tickets (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('migration', 'recovery')),
  authority_epoch TEXT CHECK ((purpose='recovery')=(authority_epoch IS NOT NULL)),
  ticket_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  device_id TEXT,
  public_key TEXT,
  challenge TEXT,
  claim_id TEXT,
  PRIMARY KEY (product, subject),
  UNIQUE (product, ticket_hash)
);

-- Disconnecting before cutover must invalidate a pending migration ticket.
-- Re-pairing the same Apple Account must not resurrect that ticket.
CREATE TRIGGER icloud_hosted_ticket_disconnect
AFTER DELETE ON icloud_sessions
BEGIN
  DELETE FROM icloud_hosted_tickets WHERE product=OLD.product AND subject=OLD.subject AND purpose='migration';
END;

CREATE TABLE icloud_hosted_replays (
  product TEXT NOT NULL,
  device_id TEXT NOT NULL,
  challenge_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (product, device_id, challenge_hash)
);
CREATE INDEX icloud_hosted_replay_expiry ON icloud_hosted_replays(product, expires_at);
