-- Only public team IDs and external references belong here.
CREATE TABLE IF NOT EXISTS managed_credential (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('appleTeam','appStore','certificate','profile','keystore','googlePlay','apns','firebase')),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 64),
  reference TEXT NOT NULL CHECK(length(reference) BETWEEN 1 AND 180),
  team TEXT,
  CHECK ((kind IN ('appStore','certificate','profile','apns')) = (team IS NOT NULL)),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, id, kind),
  UNIQUE (organization_id, kind, reference),
  FOREIGN KEY (organization_id, team) REFERENCES managed_credential(organization_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS managed_app_owner ON managed_app (organization_id, id);

CREATE TABLE IF NOT EXISTS managed_app_credential (
  organization_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  PRIMARY KEY (app_id, kind),
  FOREIGN KEY (organization_id, app_id) REFERENCES managed_app(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, credential_id, kind) REFERENCES managed_credential(organization_id, id, kind) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS managed_credential_usage ON managed_app_credential (organization_id, credential_id);
