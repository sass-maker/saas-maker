-- Last terminal execution enrollment attempt, separate from native web-token
-- renewal diagnostics. No Apple record names, identities or tokens are stored.
ALTER TABLE icloud_sessions ADD COLUMN execution_attempt_at INTEGER;
ALTER TABLE icloud_sessions ADD COLUMN execution_attempt_result TEXT CHECK (execution_attempt_result IN (
  'apple_request_failed', 'apple_account_mismatch', 'qualification_disabled', 'device_persistence_failed', 'succeeded'
));
ALTER TABLE icloud_sessions ADD COLUMN execution_apple_http_status INTEGER CHECK (execution_apple_http_status BETWEEN 100 AND 599);
ALTER TABLE icloud_sessions ADD COLUMN execution_apple_error TEXT CHECK (execution_apple_error IN (
  'AUTHENTICATION_REQUIRED', 'AUTHENTICATION_FAILED', 'ACCESS_DENIED', 'PRIVATE_DB_ACCESS_DISABLED',
  'BAD_REQUEST', 'SERVICE_UNAVAILABLE', 'THROTTLED', 'INTERNAL_ERROR', 'OTHER'
));
ALTER TABLE icloud_sessions ADD COLUMN execution_apple_response TEXT CHECK (execution_apple_response IN (
  'transport_failed', 'http_response', 'invalid_json', 'invalid_identity_list', 'missing_record_name',
  'conflicting_record_names', 'top_level_record_name', 'lookup_record_name', 'both_record_names'
));
