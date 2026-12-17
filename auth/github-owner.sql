-- An operator seeds a single verified GitHub identity before its first login.
CREATE TABLE IF NOT EXISTS pending_github_owner (
  organization_id TEXT PRIMARY KEY NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  github_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS enroll_github_owner
AFTER INSERT ON account WHEN NEW.provider_id = 'github'
BEGIN
  INSERT INTO member (id, organization_id, user_id, role, created_at)
  SELECT lower(hex(randomblob(16))), pending.organization_id, NEW.user_id, 'owner', NEW.created_at
  FROM pending_github_owner pending JOIN user u ON u.id = NEW.user_id
  WHERE pending.github_id = NEW.account_id AND lower(u.email) = lower(pending.email)
    AND u.email_verified = 1
    AND NOT EXISTS (SELECT 1 FROM member WHERE organization_id = pending.organization_id);

  DELETE FROM pending_github_owner
  WHERE github_id = NEW.account_id AND EXISTS (
    SELECT 1 FROM member WHERE organization_id = pending_github_owner.organization_id
      AND user_id = NEW.user_id AND role = 'owner'
  );
END;
