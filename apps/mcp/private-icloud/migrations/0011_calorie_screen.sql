-- One short-lived request per journal. No pixels in the sync log.
CREATE TABLE calorie_screen_requests (
  subject TEXT PRIMARY KEY,
  binding TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  caller TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  response BLOB
);
CREATE INDEX calorie_screen_expiry ON calorie_screen_requests(expires_at);
