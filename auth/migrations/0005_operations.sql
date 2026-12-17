CREATE TABLE managed_cli (
  digest TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX managed_cli_user ON managed_cli(user_id);
CREATE TABLE managed_value (
  app_id TEXT NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  environment TEXT NOT NULL CHECK(environment IN ('development','preview','production')),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('public','secret','credential')),
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, environment, name)
);
CREATE TABLE managed_build (
  app_id TEXT NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  channel TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  cache TEXT,
  PRIMARY KEY(app_id,id)
);
CREATE INDEX managed_build_time ON managed_build(app_id,created_at);
CREATE TABLE managed_activity (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  user_id TEXT REFERENCES user(id) ON DELETE SET NULL
);
CREATE INDEX managed_activity_time ON managed_activity(app_id,created_at);
