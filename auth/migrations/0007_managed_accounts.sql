-- Secondary organizations must be explicitly bound to a specific shared host.
-- The host organization is always available, even without a settings row.
CREATE TABLE managed_account (
  organization_id TEXT PRIMARY KEY NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  host_organization_id TEXT NOT NULL,
  host_project_id TEXT NOT NULL CHECK (host_project_id = 'shared'),
  apple_team_id TEXT CHECK (apple_team_id IS NULL OR
    (length(apple_team_id) = 10 AND apple_team_id NOT GLOB '*[^A-Z0-9]*')),
  FOREIGN KEY (host_organization_id, host_project_id)
    REFERENCES project(organization_id, id) ON DELETE CASCADE
);

CREATE INDEX managed_account_host ON managed_account(host_organization_id, host_project_id);

CREATE VIEW managed_account_scope AS
SELECT p.id AS host_id, p.organization_id AS host_organization_id, p.url, p.organization_id, s.apple_team_id
FROM project p LEFT JOIN managed_account s ON s.organization_id = p.organization_id
  AND s.host_project_id = p.id AND s.host_organization_id = p.organization_id
WHERE p.id = 'shared'
UNION ALL
SELECT p.id, p.organization_id, p.url, s.organization_id, s.apple_team_id
FROM managed_account s JOIN project p
  ON p.id = s.host_project_id AND p.organization_id = s.host_organization_id
WHERE s.organization_id <> p.organization_id;
