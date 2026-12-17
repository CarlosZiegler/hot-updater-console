CREATE TABLE push_enabled_app (app_id TEXT PRIMARY KEY NOT NULL);
CREATE INDEX push_history_time ON push_deliveries(created_at);
CREATE INDEX push_window_time ON push_rate_limits(window_start);
