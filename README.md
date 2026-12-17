# Hot Updater Console

Host the full Hot Updater management console on your own infrastructure using
**Nitro**. Choose a Node server, container, Vercel, Netlify, Cloudflare Workers,
or another compatible Nitro deployment target. Your backend's database,
storage, and plugins are configured separately from the console's hosting
preset.

This repository hosts the published `@hot-updater/console` package.
It does not fork the UI or require a running local CLI. Bundles, Insights,
Distribution, and events use your existing Hot Updater backend.

The console reads and writes the backend's database directly. Upgrade the
backend's `@hot-updater/*` packages first, then move the console to the
version published with them.

## Test the workspace console

On the integration branch, use the matching `zietec` checkout of
[Hot Updater](https://github.com/CarlosZiegler/hot-updater/tree/zietec).
The normal build still uses the published UI for upstream compatibility.
The optional workspace build includes the project switcher, member management,
build overview and comparison tools.

```bash
# From the Hot Updater monorepo
pnpm install --frozen-lockfile
pnpm exec nx run-many --target=build --projects=@hot-updater/console --parallel=2

# From this host repository, with the two checkouts side by side
pnpm build:workspace ../hot-updater
```

This checks the two forks together locally. It packs the UI, installs the
matching server and Cloudflare adapter in a disposable directory, checks
Worker types and tests the compiled sign-in page and protected endpoints.
It generates a temporary lockfile for the local archive. Pass an optional
second path to a new directory to retain the test output and resolved lockfile.
The build uses placeholder bindings and never deploys. Do not route production
traffic to the test output. See [organization access](auth/README.md) for
identity migration, operator permissions and the separate project bindings.

## Deploy

Follow the [Console deployment guide](https://github.com/gronxb/hot-updater/blob/main/docs/content/docs/%28latest%29/guides/console-deployment/index.mdx) to connect
your backend, configure OAuth, choose a Nitro preset, deploy, and verify.
Use Node.js 22+ and npm 11+ for the commands below.
Choose a host independently of your managed backend: see the
[hosting guide](https://github.com/gronxb/hot-updater/blob/main/docs/content/docs/%28latest%29/guides/console-deployment/index.mdx#choose-a-host)
and the [Docker deployment guide](https://github.com/gronxb/hot-updater/blob/main/docs/content/docs/%28latest%29/guides/console-deployment/docker.mdx).

```bash
git clone https://github.com/hot-updater/console.git my-app-console
cd my-app-console
npm install
# Install your backend's package, then copy its example to
# console.config.ts. For AWS:
npm install --save-exact @hot-updater/aws
cp examples/aws/console.config.ts.example console.config.ts
# Set the server runtime variables, then build and start.
npm run build:node
npm start
```

For another host, set `NITRO_PRESET=<preset>` on `npm run build` and follow its
[Nitro deployment instructions](https://nitro.build/deploy). The console requires
a server; a static-only deployment cannot handle authentication or management
operations. Your database and storage adapters must support the runtime you
choose.

## Repository layout

| File                         | Responsibility                                                    |
| ---------------------------- | ----------------------------------------------------------------- |
| `vite.config.ts`             | Loads the packaged console and Nitro through its Vite plugin      |
| `console.config.ts`          | The database, storage, and plugins your server runs               |
| `console.auth.ts`            | Google/GitHub OAuth, encrypted sessions, verified-email allowlist |
| `.env.example`               | Shared server authentication variables for local development      |
| `examples/`                  | AWS, Firebase, Supabase, and Cloudflare backend configurations    |
| `Dockerfile` / `.dockerignore` | Standalone Node image and explicit build-context allowlist        |

Choose a [backend example](examples/README.md): AWS, Firebase, Supabase, or Cloudflare.

## Authentication

GitHub and Google sign-in are included: fill in the authentication environment
variables to enable either provider. For another authentication system,
[customize the adapter and sign-in flow](https://github.com/gronxb/hot-updater/blob/main/docs/content/docs/%28latest%29/guides/console-deployment/index.mdx#custom-authentication)
in your clone.

Verified emails can manage the backend when their full address matches
`HOT_UPDATER_CONSOLE_ALLOWED_EMAILS` or their domain matches
`HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS`. Both comma-separated allowlists apply
to Google and GitHub and ignore case and surrounding whitespace. Configure at
least one allowed email or domain; leave the email list empty for domain-only access.

For example, allow everyone at `company.com` and one external operator:

```dotenv
HOT_UPDATER_CONSOLE_ALLOWED_EMAILS=operator@example.com
HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS=company.com
```

Domain entries must omit `@` and wildcards. Subdomains are separate: allowing
`company.com` does not allow `team.company.com` unless it is also listed. Removing
an email or domain blocks existing sessions on the next console request unless
another allowlist entry still permits the address.

Google addresses must be verified Gmail accounts or have a matching Google
Workspace `hd` claim, following [Google's verification guidance](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token).
Google accounts registered with third-party email addresses without a matching
`hd` claim are denied, including individually allowlisted addresses. GitHub
uses the verification status of the email returned by its provider. Email-domain
access does not check GitHub organization membership. Existing sessions require
one new sign-in when upgrading to this verification policy.

By default, OAuth state and 24-hour sessions use encrypted cookies,
without a separate auth database. Every protected read, write, and download
checks access before connecting to the backend. Keep server credentials and
mobile signing private keys out of browser code and version control.

### Optional D1 sessions on Cloudflare

To persist users and sessions, add a separate D1 binding to your console
Worker. Keep the existing backend database and bucket unchanged.

```json
{
  "binding": "AUTH_DB",
  "database_name": "console-identity",
  "database_id": "<your identity database ID>",
  "migrations_dir": "auth/migrations"
}
```

Add the object to `d1_databases` in your root `wrangler.jsonc`. Apply the SQL
with `pnpm exec wrangler d1 migrations apply AUTH_DB --local` for local tests.
Before enabling this on a deployed Worker, apply the same migrations to its
dedicated identity database and set `HOT_UPDATER_CONSOLE_AUTH_MODE=d1`.
Configure the same verified email or domain allowlist as before.

Operators sign in again when switching modes. Drizzle reads each session from
D1 on every protected request. Removing a session blocks the next request.
Persistent mode encrypts provider access and refresh tokens, disables automatic
account linking and exposes only the OAuth and session routes the console uses.
To return to cookie sessions, remove the binding and mode together and rotate
`BETTER_AUTH_SECRET` to invalidate old cookies.

To require project membership in addition to the allowlist, follow
[Organization access](auth/README.md).

## Verification

```bash
npm test
npm run test:type
npm run build:node
npm run test:node
```

CI also builds Vercel, Netlify, and Cloudflare outputs and the Docker image. Runtime smoke checks
start the actual built Node server or Worker with test-only credentials and
verify sign-in rendering plus denied anonymous reads, writes, and downloads.

## Hot Updater updates

The [Bump Hot Updater](.github/workflows/bump-hot-updater.yml) workflow checks npm every hour. When `@hot-updater/console` has a new `latest` release, `scripts/bump-hot-updater.mjs` pins the console, server, and Cloudflare packages to it, refreshes `minimumReleaseAgeExclude` and the console patch, and the workflow regenerates the lockfile and opens a `chore: update console to <version>` PR. It runs the full CI on that PR and squash-merges it when CI passes. If CI fails, the PR stays open; if the console patch no longer applies, the PR opens as a draft. To bump by hand, run `node scripts/bump-hot-updater.mjs [version]` and then `pnpm install`.
