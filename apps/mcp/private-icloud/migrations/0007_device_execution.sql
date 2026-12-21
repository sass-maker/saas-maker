-- Execution identities authorize an opted-in native device to execute bounded
-- product operations. They never authorize private Web Services credentials.
CREATE TABLE icloud_execution_devices (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  capabilities TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (product, device_id),
  UNIQUE (product, subject),
  FOREIGN KEY (product, subject) REFERENCES icloud_sessions(product, subject) ON DELETE CASCADE
);

CREATE TABLE icloud_execution_enrollments (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  ticket_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  device_id TEXT,
  public_key TEXT,
  name TEXT,
  challenge TEXT,
  claim_id TEXT,
  claim_until INTEGER,
  PRIMARY KEY (product, subject),
  UNIQUE (product, ticket_hash),
  FOREIGN KEY (product, subject) REFERENCES icloud_sessions(product, subject) ON DELETE CASCADE
);

CREATE TABLE icloud_execution_replays (
  product TEXT NOT NULL,
  device_id TEXT NOT NULL,
  challenge_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (product, challenge_hash),
  FOREIGN KEY (product, device_id) REFERENCES icloud_execution_devices(product, device_id) ON DELETE CASCADE
);
CREATE INDEX icloud_execution_replays_expiry ON icloud_execution_replays(product, expires_at);

-- A claim is never reassigned: an expired claimed mutation is indeterminate
-- until its exact device supplies a matching receipt. Encrypted contents have
-- a short retention, then only a bounded idempotency tombstone remains.
CREATE TABLE icloud_execution_jobs (
  product TEXT NOT NULL,
  subject TEXT NOT NULL,
  apple_owner TEXT NOT NULL,
  device_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  operation_key TEXT,
  args_digest TEXT NOT NULL,
  args_encrypted TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'read', 'applied', 'rejected', 'indeterminate')),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  receipt_expires_at INTEGER NOT NULL,
  delete_at INTEGER NOT NULL,
  claim_id TEXT,
  claimed_at INTEGER,
  completed_at INTEGER,
  result_encrypted TEXT,
  completion_digest TEXT,
  error_code TEXT,
  PRIMARY KEY (product, job_id),
  UNIQUE (product, subject, operation_key),
  UNIQUE (product, claim_id),
  FOREIGN KEY (product, subject) REFERENCES icloud_sessions(product, subject) ON DELETE CASCADE
);
CREATE INDEX icloud_execution_jobs_device ON icloud_execution_jobs(product, device_id, state, issued_at);
CREATE INDEX icloud_execution_jobs_expiry ON icloud_execution_jobs(product, delete_at);
