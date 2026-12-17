-- Push worker D1 schema (per-app isolated, encrypted at rest)

CREATE TABLE IF NOT EXISTS push_devices (
  app_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_push_devices_app
  ON push_devices (app_id);

CREATE TABLE IF NOT EXISTS push_deliveries (
  app_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_enc TEXT,
  state TEXT NOT NULL,
  ticket_id TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_push_deliveries_app_created
  ON push_deliveries (app_id, created_at DESC);

CREATE TABLE IF NOT EXISTS push_rate_limits (
  app_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (app_id, scope, window_start)
);
