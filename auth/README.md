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

## Project invitations

Owners and admins can invite a verified, allowlisted address. Every invitation
grants the ordinary member role for the organization and operator access to the
originating project only. The server attaches the project ID. It never trusts a
browser to pick a backend, a higher role or a different organization.

The console should send the following requests to the current HTTPS origin.
POST requests require the same origin and a JSON body. There is no email
delivery service in this example. Share the link privately with the recipient.

| Action | Method and path under `/api/auth/organization` | Input |
| --- | --- | --- |
| List organization members | GET `/list-members` | `?organizationId=demo` |
| List organization invitations | GET `/list-invitations` | `?organizationId=demo` |
| Invite a project operator | POST `/invite-member` | `{"organizationId":"demo","email":"operator@example.com","role":"member"}` |
| Cancel a project invitation | POST `/cancel-invitation` | `{"invitationId":"…"}` |
| Accept an invitation | POST `/accept-invitation` | `{"invitationId":"…"}` |
| Remove an ordinary member from the organization | POST `/remove-member` | `{"organizationId":"demo","memberIdOrEmail":"…"}` |

Filter the invitation list by `projectId` when showing project invitations.
Link to `/?invitationId=<encoded invitation ID>` on that project's origin.
The recipient signs in before accepting. A different account, an unverified
address or a different project cannot accept the link.

Removing a member revokes access to **all projects in that organization**.
For a single project, remove the grant instead. Already enrolled members can
receive additional grants through the database procedure above.

D1 runs the Better Auth acceptance and grant writes sequentially. If the
grant write fails, the new ordinary member has no project access. Inspect the
accepted invitation, verify the member, then insert the missing grant directly.

## Isolated preview sign-in

For isolated previews without a registered OAuth client, the workspace build
supports `HOT_UPDATER_CONSOLE_SIGN_IN=password`. Set organization mode, apply
all migrations including the rate limit table and omit both OAuth providers.
Use a dedicated preview database and a separate signing secret per host.
Use a provisioned test identity with a randomly generated password hashed by
Better Auth, a verified test address on the allowlist and explicit membership.
Never mark an external email address verified without verifying its owner.
There is no public registration or password reset endpoint. Rotate the test
password and delete that user's sessions when changing operators. Omit the
sign-in option for the default OAuth flow. The published console package
does not include the preview form.

## Previewing historical builds

The workspace Cloudflare example accepts a private
`HOT_UPDATER_OVERVIEW_SNAPSHOT` binding in organization mode. Use the JSON
from the snapshot CLI's `overview` command for this project only. This
replaces Overview history while the binding exists. Fingerprint groups are
local aliases. The native registry, artifacts, submissions and OTA data are
never imported. Remove the binding and redeploy to show live history.

### Show an Apple release alongside live builds

For a console whose operators can see the same apps, set the optional
Worker secret `HOT_UPDATER_APPLE_RELEASE` to a JSON object with `app`
(the display name) and `apple` (only the Apple section of the matching
CLI overview export). The card shows the check time. Refresh the secret
after a new submission or testing change. Keep keys, tester data and
the full CLI report off the Worker. Only use this on a host where every
authorized operator may see that release. A project preview with an
overview snapshot uses its own data instead. Leave both settings unset
to show just the live registry.

### First GitHub owner

GitHub appears first when both providers are configured. For GitHub-only
login, configure just the GitHub OAuth client and the console allowlist.
Switching from cookies to persistent sessions requires a new sign-in.

On a new organization, an operator can install `auth/github-owner.sql`
in the identity database after the normal migrations, then provision the
organization and its project. Before the first sign-in, insert exactly one
row into `pending_github_owner` with the organization ID, the verified
operator's numeric GitHub ID as text and their verified, allowlisted email.
Check the account and its ID independently before provisioning. The trigger
checks both values on GitHub account creation and only enrolls the owner
when the organization has no members. The record is consumed on success.
Do not pre-create users or assign email verification by hand. For existing
accounts, follow the explicit owner procedure above.

Every invitation still requires an allowlisted address. A console that
shares one backend across apps must be represented by one shared project.
Its members can manage **all** apps on that backend.

### Scheduled Apple feed

Bind a separate `RELEASE_DB` D1 database and apply `releases/migrations`
to it. In organization mode the workspace host retrieves the row for its
configured project at request time. This takes precedence over the static
Apple secret. Preview snapshots retain their own history. Each project
displays one release summary. Use the local Apple sync command in the
companion CLI to publish it. The Worker needs no Apple credentials.

### Managed projects on a shared installation

Build the companion console fork using the workspace build script. Apply the
identity migrations through 0012 to AUTH_DB. Set HOT_UPDATER_MANAGED_APPS to
"1" on the organization host whose project ID is "shared". Keep the owner
allowlist. Set PROJECT_VAULT_KEY to a secret containing 32 random bytes in
base64. Preserve that key on subsequent deployments. Changing it without a
migration makes existing sealed values unreadable.

Open /projects to create a project, copy its CLI command and invite a verified
GitHub account by email. Share the generated invitation link with that person.
The invitation is accepted explicitly by the matching signed-in account.
A managed invitation never grants membership of the shared backend.
Only allowlisted organization owners and admins have access to its global
tools. The older organization invitation API is disabled on this host.
Invited users outside the allowlist can use only the managed project routes.

Each project has its own grants, history, activity, public variables, sealed
configuration and optional [push service](../automation/push/README.md).
Creating a project does not provision OTA storage, move old bundles or add
release credentials to the CLI. Build history is a projection populated by
an operator. Never infer ownership from a version string. MANAGED_APPLE_PROJECT
can identify the one managed Pomina project allowed to read the existing
shared Pomina release summary. Leave APPLE_EVENTS_ENABLED unset until the
separate webhook service is configured.

Pair the CLI only from a terminal you control. The eight-hour session replaces
previous pairings and can be revoked under Projects. Public variables require
the EXPO_PUBLIC_ prefix. Sealed values cannot be downloaded by the CLI.
This version continues to use locally provisioned signing and release adapters.

### Accounts on a shared installation

Apply `0007_managed_accounts.sql` before updating the Worker. It adds
a host binding and a view without moving existing projects. The shared
project's organization remains the default. An owner or admin of that
organization can create a separate account and becomes its first owner.
Each account uses Better Auth organization and member records. Creating
an account grants no permissions on the legacy shared backend.

Use `/api/auth/apps?account=<organization-id>` to select an account on reads
and writes. The registry includes `accountId`, visible `accounts` and
`canCreateAccount`. The current account's `canCreate` controls project
creation and Apple Team ID editing. Shared host administrators can POST
`{action:"createAccount",name,slug,appleTeamId?}` to select the new account.
Slugs are globally unique for organizations. Project slugs are unique
within each account. Use `{action:"setAppleTeam",appleTeamId}` with ten
uppercase letters or digits, or null to clear. Only organization admins
and owners see the identifier. It is descriptive and never authorizes
signing, selects a credential or contacts Apple.

Include the account ID in invitation links. Verified guests see only
accounts with a valid invitation or project grant. An invitation alone
does not allow project operations. The CLI can send `accountId` with
`projects` or `create` to select an account. Existing clients can keep
using a linked app ID. Each operation checks current project access.

### Project directory

Apply migration 0008 to AUTH_DB before deploying this directory. The optional
`managed_app_icon.png` column stores a base64-encoded PNG thumbnail without
the data URI prefix, up to 24 KiB encoded. Use the project's actual app icon
at 96 × 96 pixels. Bind the asset to the exact managed app ID and verify
the organization before inserting it. Never match a slug across accounts.
The directory uses a monogram until a thumbnail is provided.

The directory reports up to 90 UTC days of recorded builds and operations
for the caller's visible projects. Counts do not depend on the per-project
history page limits. A recorded build is independent of a CLI action.
A completed local command does not imply store approval.

### Account settings on managed hosts

Apply migrations 0009 through 0012 in order before deploying the companion
UI and host. Existing users keep their current login and no second factor
is enabled automatically. Keep BETTER_AUTH_SECRET stable. Re-encrypt existing
authenticator seeds before rotating this key. A rollback must retain the
second-factor checks once anyone has enrolled.

Use the avatar menu or open `/projects?settings=profile`. The console stores a
128 × 128 PNG for custom avatars. The browser crops and encodes the image.
The security tab lists configured providers, with GitHub first. Connecting
an additional provider requires a recent session and a matching email. The
last usable identity stays connected. Session management covers browsers.

Social sign-in establishes the primary session. The host checks a separate
session proof on protected routes for enrolled accounts. Setup requires a
login within 15 minutes. Save the eight single-use recovery codes before
confirming the authenticator code. Changing the enabled state revokes other
browser sessions and the user's CLI and MCP grants.

[Install the workspace CLI](https://github.com/CarlosZiegler/hot-updater/blob/zietec/experiments/tanstack-mcp/hu.md#install-hu)
and run `hu --help`. For a custom host, configure its HTTPS origin before
pairing. Start `hu mcp login`, approve the scope in `/projects?settings=mcp`
and check `hu mcp status`. Register the installed executable with the client
using the arguments `mcp serve`. The workspace login (`hu login`) is separate.
Project is the default and preserves existing connections. Organization
includes all currently accessible projects in the selected organization.
Global includes all currently accessible projects across organizations on
this host. Both directory scopes follow new and removed permissions on each
read. Migration 0012 adds directory approvals and a combined view without
changing existing project rows. Revoke a global connection from any of the
user's organizations. Changing two-factor enrollment revokes all scopes.
The pairing code expires after three minutes. The resulting read grant lasts
eight hours, rechecks project access on each read and can be revoked early.
Use `hu mcp serve` for stdio clients. Use a separate profile name per project.

Organization admins can assign Apple teams and provider references under
`/projects?settings=credentials`. Keep signing material on the build host or
in a vault. Use only a local alias or a 1Password reference in this directory.
Assignments document the intended project setup. The runner and push service
still require their own configuration.

### Workflow activity and Apple status

Apply 0013_ci_runs to AUTH_DB before publishing this host. Existing activity
stays intact. Read access is checked against the current app membership for
each request. Both the project page and MCP read the same allowlisted Apple
fields from RELEASE_DB. The shared Apple record is reserved for the explicitly
bound Pomina project. The timestamp is the last successful check.

The optional local collector at automation/github/sync.ts reads the last
30 runs of one approved workflow through gh. It uses no build logs. Configure
~/.config/hu/github.json with app (managed app ID), repository (owner/name),
workflow (file name), branches (array of approved branch names), gh and
wrangler (absolute executable paths). Bind AUTH_DB in ~/.config/hu/ci-db.json.
Keep both files private. Run with Node 26 for a preview. Append --publish
to import each completed run and attempt once. A local scheduler can run
this command every 15 minutes. It depends on the signed-in Mac, GitHub CLI
and Wrangler sessions. No credentials are copied to the build runner.

Only the ios job supplies optional check annotations. The Xcode cache title
takes hits/tasks. The Hot Updater iOS title takes the registered build UUID,
channel, version, number and destination (none or testflight), separated by
spaces. Older workflows report elapsed seconds and outcome without inventing
cache counts or store status. Compiler task reuse differs from a build cache hit.
