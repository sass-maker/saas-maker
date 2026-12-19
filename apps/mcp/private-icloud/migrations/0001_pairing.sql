-- Separate database per product. Scope all rows, leases and cryptographic
-- credentials to the configured product even if a test database is shared.
CREATE TABLE icloud_sessions (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  encrypted_token TEXT,
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (product, subject),
  UNIQUE (product, apple_owner)
);
CREATE TABLE icloud_pairings (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'connect' CHECK (purpose IN ('connect', 'disconnect')),
  ticket_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  browser_hash TEXT,
  oauth_state_hash TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  pending_owner TEXT,
  pending_token TEXT,
  confirmation_hash TEXT,
  PRIMARY KEY (product, subject),
  UNIQUE (product, ticket_hash),
  UNIQUE (product, browser_hash)
);
CREATE INDEX icloud_pairing_expiry ON icloud_pairings(product, expires_at);
