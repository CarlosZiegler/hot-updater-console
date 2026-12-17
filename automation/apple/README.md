# Apple release sync

Run one app per configuration. An app has a unique console project ID, numeric App Store Connect app ID and webhook secret. Keep this Worker separate from the console. Both use the same release database. The console never receives the App Store Connect key.

| Entry | Worker secrets | Trigger |
| --- | --- | --- |
| `src/receiver.ts` | `APPLE_WEBHOOK_SECRET` | Signed POST only. Remove the cron trigger. |
| `src/poller.ts` | `ASC_PRIVATE_KEY`, `ASC_KEY_ID`, and team keys only `ASC_ISSUER_ID` | Cron only. Keep routes empty, Workers.dev and preview URLs off. |
| `src/index.ts` | Both sets | Refresh in the background on new events and every 15 minutes. Without Apple API credentials this entry only records events. |

Separate receiver and poller deployments can share the same project and release database. Give each Worker its own name. Only the receiver needs an HTTPS route. No worker has an administrative HTTP endpoint.

## Setup

1. Install the host dependencies with `pnpm install --frozen-lockfile`. From this folder, copy `wrangler.example.jsonc` to an ignored `wrangler.apple.local.jsonc`. Set the entry, name, D1 database and triggers. For a receiver, configure a custom domain or route for `/webhooks/apple/<APPLE_APP_ID>`.
2. Set `PROJECT_ID` to the console's project ID (lowercase letters, digits and hyphens), `APPLE_APP_ID` to Apple's numeric app ID as a string and `APP_NAME` to the display label. Do not assign multiple apps to a single project row.
3. On the release D1 only, apply `../../releases/migrations/0001_apple.sql` once if the console did not already create `apple_release`. Apply `migrations/0001_events.sql` before either Worker runs. This migration uses a separate migration history.
4. Use Wrangler secret bindings. The webhook needs a unique random value of at least 32 characters. Apple API reads require a PKCS#8 P-256 private key in PEM format and its key ID. Supply the issuer UUID only for team keys. Prefer an individual account restricted to the intended app with the minimum permissions to read builds, build uploads, beta details and store versions. The poller generates five-minute ES256 tokens in memory.
5. Check the target configuration and bundle before deployment. For split deployments repeat with the second configuration and the appropriate secrets. Set the webhook URL only after the receiver secret is active.

```sh
pnpm exec wrangler deploy --dry-run --config wrangler.apple.local.jsonc
pnpm exec wrangler d1 migrations apply RELEASE_DB --remote --config wrangler.apple.local.jsonc
pnpm exec wrangler deploy --config wrangler.apple.local.jsonc
pnpm exec wrangler secret put APPLE_WEBHOOK_SECRET --config wrangler.apple.local.jsonc
pnpm exec wrangler secret put ASC_KEY_ID --config wrangler.apple.local.jsonc
pnpm exec wrangler secret put ASC_PRIVATE_KEY --config wrangler.apple.local.jsonc
# For team keys only
pnpm exec wrangler secret put ASC_ISSUER_ID --config wrangler.apple.local.jsonc
```

## Webhooks

In App Store Connect select the matching app, enter the HTTPS URL with its app ID and use the same secret phrase. Subscribe to `BUILD_UPLOAD_STATE_UPDATED`, `APP_STORE_VERSION_APP_VERSION_STATE_UPDATED` and `BUILD_BETA_DETAIL_EXTERNAL_BUILD_STATE_UPDATED`. A signed test ping or unrelated event returns 204 without scheduling work. Invalid signatures return 401. The receiver verifies the raw bytes against Apple's HMAC before parsing, caps input at 64 KiB and rejects a conflicting app relationship. Apple's documented payloads typically carry only the changed resource ID. The unique signing secret binds these events to an app.

Each recognized event writes only the event ID, resource ID, app and project, type, state and timestamps. Duplicate deliveries are acknowledged once stored. No payload, credentials, device information or review text are saved. Without API access, query the event log for changes awaiting confirmation. A completed upload does not prove internal tester access.

```sql
SELECT event_type, state, occurred_at, received_at
FROM apple_webhook_event
WHERE project_id = ? AND app_id = ? AND reconciled_at IS NULL
ORDER BY received_at DESC LIMIT 20;
```

## Polling and recovery

The poller checks up to 50 recent iOS builds and up to 200 returned iOS upload records. A more recent upload can be pending even while a previous build is in internal testing. The internal testing field requires Apple's explicit `IN_BETA_TESTING` on a valid, unexpired build for the target version. A missing beta detail for the target triggers a second lookup. Store selection uses the matching iOS version's build relationship. The dashboard accepts numeric build numbers of up to nine digits and two- or three-component version names.

A successful poll writes the console's `{ app, apple }` summary and marks earlier events as checked in one D1 batch. The timestamp records when the poll started. A slower response cannot overwrite a newer check. A checked event indicates an API refresh, not proof that Apple already reflected the event. Failed calls leave the previous summary intact. Inspect the cron status, key permissions and pending events if the dashboard timestamp stops advancing. The next cron retries independently of webhook delivery.

Run tests from this directory using `../../node_modules/.bin/tsc -p tsconfig.json` and `../../node_modules/.bin/vitest run --config vitest.config.ts`. Tests use synthetic keys, mocked Apple responses and in-memory SQLite.

References include [Apple signature verification](https://developer.apple.com/documentation/appstoreconnectapi/configuring-webhook-notifications), [event examples](https://developer.apple.com/documentation/appstoreconnectapi/webhook-events) and [Apple API tokens](https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests).
