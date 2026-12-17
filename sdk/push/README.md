# ZieTec Push

Install the packed private package on both sides. From the repository root, install project dependencies and run `npm pack ./sdk/push`. Install the resulting tarball in the consuming projects. The app supplies expo-notifications, expo-crypto, expo-secure-store and react-native. Use a development or release build with the appropriate notification capabilities. The server requires fetch and Web Crypto.

## App

```ts
import { createNativePush } from "@zietec/push/native"

const enrollment = createNativePush({
  projectId: "atlas-production",
  async sync(input) {
    await authenticatedApi.syncInstallation(input)
  },
  onError() { reportEnrollmentUnavailable() },
})
await enrollment.start()
```

Start one instance per signed-in session after the user opts in to remote
notifications. Use a separate public project identifier per environment.
In native mode iOS registers an APNs token and Android registers an FCM
token. The native entry point never requests an Expo push token or an EAS UUID.
The optional Expo relay requires an explicitly allowlisted project on the Worker,
allowExpo on the server and createExpoPush with mode "expo" and easProjectId.

The app owns permission prompts, Android channel setup, presentation,
notification actions and scheduling. Local reminders work independently.
The SDK reads existing permissions, stores a random identifier in SecureStore
and listens for token changes and foreground transitions. No server key goes
in the mobile app. The identifier may survive reinstallation on iOS.
Use getDeviceId() for an opted-in test installation. Never log tokens.

Call refresh() after permission changes. Call and await unregister() before
logout, account switches or withdrawal of consent while the old session is
still valid. A failed request needs reconciliation by the app's backend.
stop() only removes listeners. Clear outdated bindings on the server when
revoking sessions. In-flight notifications cannot be recalled.

## Backend

```ts
import { createPush } from "@zietec/push/server"

const push = createPush({ key: env.PROJECT_PUSH_KEY })

// Authenticated registration handler. Bind identity to the session.
await push.sync(session.user.id, input)

// Trusted application event
const result = await push.send({
  to: userId,
  title: "Update",
  body: "Open the app.",
  requestId: event.uuid,
})
for (const item of result.deliveries) {
  if (item.status >= 400) reportQueueFailure(item.status)
  else saveRequestForLater(item.requestId)
}
```

Create a key for the specific app in Projects → Push notifications.
The backend authenticates the caller, enforces device ownership and consent,
and validates all incoming input. Use opaque user IDs. Never accept the
account ID or a send operation from the enrollment body. The project is
determined by the server key. Rotate keys on the server only.

Use a stable UUID per event for retries. Each device gets a separate
request ID, scoped to the project, account and installation. An empty
deliveries list means no registered devices. Up to 16 devices are supported
per user per project. Larger groups return HTTP 409. Inspect each status
for partial failures. Query push.receipt(item.requestId) later. Accepted
means the provider accepted the message. It does not confirm display.
Request history expires after 30 days.

Provider credentials and project activation are separate from SDK installation.
See automation/push/README.md in the console repository. Keep sensitive data
out of lock-screen notifications.
