-- Record only credential lifecycle events. Existing session and owner pins
-- remain intact; older credentials have an unknown last-rotation timestamp.
ALTER TABLE icloud_sessions ADD COLUMN token_updated_at INTEGER;
ALTER TABLE icloud_sessions ADD COLUMN disconnected_at INTEGER;
ALTER TABLE icloud_sessions ADD COLUMN disconnect_reason TEXT CHECK (disconnect_reason IN (
  'apple_authentication_rejected', 'replacement_token_missing', 'request_interrupted', 'response_unusable', 'credential_unreadable'
));
