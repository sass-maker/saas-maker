-- Standalone browser revocation has its own expiring challenge. It cannot
-- invalidate any MCP pairing until a verified Google subject confirms revocation.
CREATE TABLE icloud_browser_revocations (
  product TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  oauth_state_hash TEXT,
  subject TEXT,
  confirmation_hash TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (product, browser_hash)
);
CREATE INDEX icloud_browser_revocation_expiry ON icloud_browser_revocations(product, expires_at);
