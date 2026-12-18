CREATE TABLE IF NOT EXISTS managed_mcp (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  digest TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
);
CREATE INDEX IF NOT EXISTS managed_mcp_owner ON managed_mcp(user_id, organization_id);
CREATE INDEX IF NOT EXISTS managed_mcp_expiry ON managed_mcp(expires_at);
