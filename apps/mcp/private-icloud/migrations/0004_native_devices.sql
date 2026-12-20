-- Existing encrypted credentials use the browser API identifier. Native
-- credentials are encrypted and used with their separate API identifier.
ALTER TABLE icloud_sessions ADD COLUMN credential_source TEXT NOT NULL DEFAULT 'browser'
  CHECK (credential_source IN ('browser', 'device'));

-- Device authorization belongs to a pinned product/session. Deleting the
-- parent session revokes all device identities, pending enrollments and replays.
CREATE TABLE icloud_devices (
  product TEXT NOT NULL,
  device_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  public_key TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_renewed_at INTEGER NOT NULL,
  PRIMARY KEY (product, device_id),
  FOREIGN KEY (product, subject) REFERENCES icloud_sessions(product, subject) ON DELETE CASCADE
);
CREATE INDEX icloud_devices_subject ON icloud_devices(product, subject);

CREATE TABLE icloud_device_enrollments (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  ticket_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  device_id TEXT,
  public_key TEXT,
  name TEXT,
  challenge TEXT,
  claimed_lease TEXT,
  PRIMARY KEY (product, subject),
  UNIQUE (product, ticket_hash),
  FOREIGN KEY (product, subject) REFERENCES icloud_sessions(product, subject) ON DELETE CASCADE
);
CREATE INDEX icloud_device_enrollment_expiry ON icloud_device_enrollments(product, expires_at);

-- A signed challenge is consumed only after signature verification and lease
-- acquisition. Keep consumed nonces past expiry to avoid delayed-retry races.
CREATE TABLE icloud_device_replays (
  product TEXT NOT NULL,
  challenge_hash TEXT NOT NULL,
  device_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (product, challenge_hash),
  FOREIGN KEY (product, device_id) REFERENCES icloud_devices(product, device_id) ON DELETE CASCADE
);
CREATE INDEX icloud_device_replay_expiry ON icloud_device_replays(product, expires_at);
