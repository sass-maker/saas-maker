-- An authorized device's exact private access refusal requires browser
-- pairing for its product/OAuth connection. This policy is separate from the
-- best-effort last-attempt diagnostic fields and survives a browser reconnect.
ALTER TABLE icloud_sessions ADD COLUMN native_browser_required_at INTEGER;
UPDATE icloud_sessions SET native_browser_required_at = native_attempt_at
WHERE native_apple_http_status = 403 AND native_apple_error = 'PRIVATE_DB_ACCESS_DISABLED'
  AND native_attempt_at IS NOT NULL;
