-- Only the terminal result of a verified native credential attempt is kept.
-- This never stores Apple response bodies, request details or credentials.
ALTER TABLE icloud_sessions ADD COLUMN native_attempt_at INTEGER;
ALTER TABLE icloud_sessions ADD COLUMN native_attempt_result TEXT CHECK (native_attempt_result IN (
  'apple_request_failed', 'apple_account_mismatch', 'apple_rotation_missing',
  'credential_encryption_failed', 'credential_persistence_failed', 'succeeded'
));
ALTER TABLE icloud_sessions ADD COLUMN native_apple_http_status INTEGER CHECK (native_apple_http_status BETWEEN 100 AND 599);
ALTER TABLE icloud_sessions ADD COLUMN native_apple_error TEXT CHECK (native_apple_error IN (
  'AUTHENTICATION_REQUIRED', 'AUTHENTICATION_FAILED', 'ACCESS_DENIED', 'PRIVATE_DB_ACCESS_DISABLED',
  'BAD_REQUEST', 'SERVICE_UNAVAILABLE', 'THROTTLED', 'INTERNAL_ERROR', 'OTHER'
));
ALTER TABLE icloud_sessions ADD COLUMN native_apple_response TEXT CHECK (native_apple_response IN (
  'transport_failed', 'http_response', 'invalid_json', 'decoded', 'missing_rotation', 'rotated'
));
