CREATE TABLE IF NOT EXISTS apple_webhook_event (
  project_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  state TEXT NOT NULL,
  occurred_at INTEGER,
  received_at INTEGER NOT NULL,
  reconciled_at INTEGER,
  PRIMARY KEY (project_id, app_id, event_id)
);
CREATE INDEX IF NOT EXISTS apple_webhook_pending
  ON apple_webhook_event (project_id, app_id, received_at)
  WHERE reconciled_at IS NULL;
