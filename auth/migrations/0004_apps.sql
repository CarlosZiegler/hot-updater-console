CREATE TABLE managed_app (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  slug TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 48),
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, slug)
);

CREATE TABLE managed_app_member (
  app_id TEXT NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'developer', 'publisher', 'admin')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, user_id)
);

CREATE INDEX managed_app_member_user ON managed_app_member (user_id, app_id);

CREATE TABLE managed_app_invitation (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL REFERENCES managed_app(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'developer', 'publisher', 'admin')),
  inviter_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (app_id, email)
);

CREATE INDEX managed_app_invitation_email ON managed_app_invitation (email, expires_at);
CREATE INDEX managed_app_invitation_inviter ON managed_app_invitation (inviter_id, app_id);

-- Inherited administrators always take precedence over a direct grant.
CREATE VIEW managed_app_access AS
SELECT a.id AS app_id, m.user_id, 'admin' AS role, 1 AS inherited
FROM managed_app a JOIN member m ON m.organization_id = a.organization_id
WHERE m.role IN ('owner', 'admin')
UNION ALL
SELECT g.app_id, g.user_id, g.role, 0 AS inherited
FROM managed_app_member g JOIN managed_app a ON a.id = g.app_id
WHERE NOT EXISTS (
  SELECT 1 FROM member m WHERE m.organization_id = a.organization_id
    AND m.user_id = g.user_id AND m.role IN ('owner', 'admin')
);
