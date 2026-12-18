-- Keep all existing single-project approvals and their foreign keys unchanged.
CREATE TABLE IF NOT EXISTS managed_mcp_directory (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('organization','global')),
  organization_id TEXT REFERENCES organization(id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  digest TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
  CHECK ((scope='organization') = (organization_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS managed_mcp_directory_owner ON managed_mcp_directory(user_id, organization_id);
CREATE INDEX IF NOT EXISTS managed_mcp_directory_expiry ON managed_mcp_directory(expires_at);

CREATE VIEW IF NOT EXISTS managed_mcp_connection AS
SELECT id,user_id,'project' AS scope,organization_id,app_id,origin,challenge,digest,created_at,expires_at,revoked
FROM managed_mcp
UNION ALL
SELECT id,user_id,scope,organization_id,NULL,origin,challenge,digest,created_at,expires_at,revoked
FROM managed_mcp_directory;
