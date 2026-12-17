# Organization access

Use a separate console Worker for each project. Each Worker keeps its own
backend database, storage bucket, origin, OAuth configuration and signing
secret. The only shared database is the dedicated identity database bound
as `AUTH_DB`. Use a consistent verified-email allowlist across these consoles.
Never select a backend using a query parameter or client-supplied project ID.

1. Apply **all** migrations in `auth/migrations` to the identity database, even
   if you use only persistent sessions. Start with a separate test environment.
2. Set `HOT_UPDATER_CONSOLE_AUTH_MODE=organization` and
   `HOT_UPDATER_CONSOLE_PROJECT_ID=atlas`. Set `BETTER_AUTH_URL` to the exact
   HTTPS origin, with no trailing slash. Without a matching project and
   membership, a successful login shows the forbidden screen.
3. Have the first operator sign in. Check their verified identity in the
   identity database, then provision the organization and project there.
   Replace all example values with your own. Store origins only, never
   credentials. The first owner is assigned explicitly by an administrator.

```sql
INSERT INTO organization (id, name, slug, created_at)
VALUES ('demo', 'Demo', 'demo', unixepoch() * 1000);

INSERT INTO project (id, organization_id, name, url)
VALUES ('atlas', 'demo', 'Atlas', 'https://console.example.com');

INSERT INTO member (id, organization_id, user_id, role, created_at)
SELECT 'first-owner', 'demo', id, 'owner', unixepoch() * 1000
FROM user WHERE email = 'owner@example.com' AND email_verified = 1;
```

Organization owners and admins have access to all projects in their organization.
An ordinary member needs an explicit project grant. Every authorized operator has
full access to the project backend. Do not assign access for read-only use.
The organization access check runs before the existing backend configuration
is resolved. The console interface can use the optional `principal.workspace`
to switch between authorized origins. Cookies remain host-only, so a separate
sign-in may be needed when switching hosts.

To grant an existing member access to another project, use its member ID
and insert a grant in the identity database. The database enforces matching
organizations. Delete the grant to revoke access on the next request.

```sql
INSERT INTO project_member (organization_id, project_id, member_id)
VALUES ('demo', 'atlas', 'existing-member');
```

Test both an authorized and an unrelated account before routing traffic.
For rollback, keep organization checks enabled or take the console offline.
Switching to allowlist-only mode would grant every allowed address full access.
