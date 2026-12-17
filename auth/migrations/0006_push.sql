CREATE TABLE managed_push_key (
  app_id TEXT PRIMARY KEY NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  digest TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
