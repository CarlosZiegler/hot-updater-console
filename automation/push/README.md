# Private push Worker

Standalone Cloudflare Worker for private, service-binding-only APNs and FCM push notification dispatch backed by D1 (`PUSH_DB`) and Cloudflare Queues (`QUEUE`).

## Architecture & Files

- `index.ts` — Worker entrypoint (`fetch` and `queue` handlers, validation, idempotency, rate limiting, delivery state machine).
- `crypto.ts` — AES-256-GCM encryption/decryption using `PUSH_KEY` (base64 32 random bytes) with Additional Authenticated Data (AAD) bound to `appId` and record ID.
- `expo.ts` — Expo Push API v2 client for single-target `/push/send` and `/push/getReceipts`.
- `migrations/0001_init.sql` — D1 schema (`push_devices`, `push_deliveries`, `push_rate_limits`).
- `wrangler.jsonc` — Template Wrangler configuration with no public routes (`workers_dev: false`, `preview_urls: false`).
- `index.spec.ts` — Focused Vitest suite using mocked D1, Queue, and `fetch`.

## Private Service Binding API

All endpoints require `POST` with a JSON object body (max 16 KiB) over a trusted Cloudflare Service Binding:

| Endpoint | Body | Response |
| --- | --- | --- |
| `POST /register` | `{ appId, deviceId, provider, token }` | `200 { ok: true }` |
| `POST /unregister` | `{ appId, deviceId }` | `200 { ok: true, removed: boolean }` |
| `POST /send` | `{ appId, deviceId, requestId, title, body, data? }` | `202 { ok: true, id, state: "queued", deduplicated: false }` (or `200` on idempotent replay, `409` on payload mismatch, `404` if unregistered, `429` if rate limited) |
| `POST /status` | `{ appId }` | `200 { enabled: boolean, devices: number, recent: [{ state, created, id }] }` |

Validation rules:
- `appId` and `requestId`: UUID strings.
- `deviceId`: `1..128` safe identifier characters (`[A-Za-z0-9._:@-]`).
- `token`: Native token for the selected provider.
- `title` / `body`: non-empty strings bounded below Expo's 4096-byte payload limit.
- `data` (optional): up to 10 text values, 1 KB together, for the app to read when the notification is opened. Keys are letters, digits and `_`. Delivered under `body` (an object from APNs, JSON text from FCM), where expo-notifications reads it.
- When `PUSH_ENABLED !== "1"`, mutating endpoints return `503` and queued sends do not call Expo; `/status` continues returning `enabled: false`.

## Security & Privacy Guarantees

- **Encrypted at rest**: Device push tokens and queued message payloads are encrypted with AES-256-GCM (`PUSH_KEY`) using random 96-bit IVs and AAD bound to `appId` (plus `deviceId` or `requestId`).
- **Payload minimization**: Encrypted message payloads (`payload_enc`) are scrubbed to `NULL` immediately after the send attempt completes. Queue messages carry only IDs, never tokens or message content.
- **No leakage**: Tokens, titles, bodies, raw Expo error messages (which may echo push tokens), and environment secrets are never logged or returned in HTTP responses.
- **Per-app isolation**: Registrations, idempotency keys `(appId, requestId)`, rate limits, AAD encryption binding, and optional Expo access tokens are strictly scoped per `appId`.

## Optional Expo relay

The deployed default is direct delivery only. The Worker checks registrations,
send jobs and receipts against EXPO_PUSH_APPS, an optional comma-separated
list of app UUIDs. With no list, the relay is disabled for every project.
An unavailable native provider never causes a switch to the Expo relay.
An admin can enable sending once at least one provider has a readable
configuration. The console checks key format locally. Only an actual
device test establishes that the provider accepts the credentials.

- **Single-target sends**: `POST https://exp.host/--/api/v2/push/send` with `{ to, title, body }` and optional per-app `Authorization: Bearer <token>` from `EXPO_ACCESS_TOKENS`.
- **No duplicate retries on ambiguous send failures**: Each send job atomically transitions `queued -> sending` before calling Expo. Network errors, timeouts, HTTP `5xx`, and malformed ticket responses transition to `send_ambiguous` and are acknowledged (`ack`) without retry to avoid submitting the same job twice.
- **Delayed receipt check**: On a successful push ticket (`status: "ok"`), the Worker enqueues a receipt job delayed by 15 minutes (`delaySeconds: 900`) that calls `POST https://exp.host/--/api/v2/push/getReceipts` with `{ ids: [ticketId] }`. Because `getReceipts` is read-only, transient `429`/`5xx`/network failures use bounded retries.
- **Exact registration invalidation**: `DeviceNotRegistered` (from either the immediate push ticket or the delayed receipt) deletes `push_devices` only where `(app_id, device_id, registration_id)` matches the exact original registration used for that send, preserving any newer re-registration.

## Configuration & Testing

1. Replace `REPLACE_WITH_D1_DATABASE_ID` in `wrangler.jsonc` and apply all migrations to `PUSH_DB`.
2. Set secrets via `wrangler secret put` (never commit secrets):
   - `PUSH_KEY`: base64-encoded 32 random bytes.
   - `EXPO_ACCESS_TOKENS` (optional): JSON object mapping `appId` UUIDs to Expo access tokens.
3. Set `PUSH_ENABLED` to `"1"` when ready to enable processing.
4. Type-check and run tests from the host workspace (no extra installs needed):
   ```sh
   ../../node_modules/.bin/tsc -p tsconfig.json --noEmit
   (cd ../.. && pnpm exec vitest run automation/push)
   ```

## Application integration

Apply both push migrations to a separate D1 database. Create the queue and
bind the private Worker as PUSH_SERVICE in the console. Keep project controls
enabled. With PUSH_ENABLED set to "1", new projects still start paused.
An admin can enable one app under Projects → Push notifications, then
generate its server key. Rotation invalidates the previous key immediately.
Pausing cancels queued sends. Requests already in flight cannot be recalled.
The daily cleanup removes history after 30 days and clears stale payloads.

Install the server key only on the application's backend. Authorize the
signed-in user and check device ownership there. A project server key can
address any device in its project. Never expose it in the app.
Collect a native APNs or FCM token only with consent and send it to your backend.
Use this server-side helper for the console gateway.

```ts
async function push(input: Record<string, unknown>) {
  const response = await fetch(new URL("/api/auth/push", consoleOrigin), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + serverKey,
    },
    body: JSON.stringify(input),
  })
  if (!response.ok) throw new Error("Push request failed (" + response.status + ")")
  return response.json()
}

const { deviceId } = await push({ action: "register", provider: "apns", token: nativeIosToken })
const { requestId } = await push({
  action: "send", to: deviceId, title: "Update", body: "Open the app.",
  requestId: crypto.randomUUID(),
})
// Check later. Native providers respond to the send request directly.
const receipt = await push({ action: "receipt", requestId })
// On logout or consent withdrawal
await push({ action: "unregister", deviceId })
```

Store one opaque ID per installation and refresh registration on token
changes. A backend can pass an existing deviceId to replace its token.
Use one UUID per logical send and persist it before submitting if retrying.
The service generates a UUID when omitted. A successful send response
acknowledges the request only. An accepted receipt confirms provider
acceptance. Neither confirms arrival or a read on the phone.
The GENERIC_PUSH_ONLY console variable points to the Pomina project ID.
That route replaces caller content with a fixed message and drops `data`.

The private /settings route accepts appId and enabled. The private /receipt
route accepts appId and requestId. Only the console binding should call these
routes. App servers use the gateway above, which derives the project from
the key. Register with an explicit provider, either apns or fcm. Configure the provider before enabling the app.

## Native providers and account delivery

Apply migration 0003 before deploying the Worker, then deploy the gateway.
The [private SDK](../../sdk/push/README.md) keeps the device ID on the phone
and binds it to the current account through an authenticated app backend.
The Worker stores a per-project HMAC of the opaque user ID. Replacing a
token or account invalidates pending deliveries for the old registration.

Set NATIVE_PUSH_PROJECTS as a secret on the private Worker only. It is a
JSON object keyed by managed app UUID. Each app may have either provider or
both. Never reuse App Store Connect credentials for APNs.

```json
{
  "<managed-app-uuid>": {
    "apns": {
      "teamId": "<team-id>",
      "keyId": "<APNs-key-id>",
      "privateKey": "<PKCS8-PEM>",
      "bundleId": "org.example.atlas",
      "sandbox": false
    },
    "fcm": {
      "projectId": "<firebase-project-id>",
      "clientEmail": "<service-account-email>",
      "privateKey": "<PKCS8-PEM>"
    }
  }
}
```

Use a dedicated Firebase service account permitted to send messages.
Keep development and production in separate managed projects. Match the
APNs environment to the signed application. Missing native configuration
returns HTTP 503 at registration and does not fall back to Expo.
The gateway accepts register with provider (expo, apns or fcm), userId,
deviceId and token. An unregister with userId removes only that account's
binding. sendUser takes userId, title, body and optional requestId.
The Worker checks registration ownership at enqueue and before dispatch.
Native provider responses finalize the delivery directly. Expo uses the
existing delayed ticket lookup. No provider confirms user interaction.

## Use a sender for selected apps

The private Worker also accepts named provider bindings. Store each provider
credential as its own Worker secret. Keep the existing per-project server
keys and controls. Never put the provider's private key in the app or browser.
All examples below use synthetic values.

- In NATIVE_PUSH_PROJECTS, set an approved UUID entry to
  `{"apns":{"credential":"STUDIO_PROD"},"fcm":{"credential":"STUDIO"}}`.
- PUSH_APNS_STUDIO_PROD contains teamId, keyId, privateKey, sandbox (boolean)
  and targets, an object mapping approved UUIDs to exact iOS bundle IDs.
  Keep separate aliases for each Apple team and environment.
- PUSH_FCM_STUDIO contains clientEmail, privateKey and targets, an object
  mapping approved UUIDs to Firebase target project IDs. The service account
  needs sending rights in every target project.

A route and a matching targets entry are both required. Omit a provider to
disable its configuration. The existing inline format is still supported.
Never use a wildcard or fall back to another app's configuration. Verify
provider status before enabling delivery. Test one opted-in device first.
