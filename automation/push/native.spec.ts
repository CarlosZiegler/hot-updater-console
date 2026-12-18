import { afterEach, it, expect, vi } from "vitest";
import { nativeState, sendNative } from "./native";
const message = { title: "Demo", body: "Update" };
afterEach(() => vi.unstubAllGlobals());
async function keys(apple: boolean) {
  const algorithm = apple
    ? { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" }
    : {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      };
  const pair = (await crypto.subtle.generateKey(algorithm, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  const privateKey =
    "-----BEGIN PRIVATE KEY-----\n" +
    btoa(String.fromCharCode(...new Uint8Array(pkcs8))) +
    "\n-----END PRIVATE KEY-----";
  return {
    privateKey,
    verify: async (jwt: string) => {
      const [header, claims, sig] = jwt.split(".");
      const decode = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
      expect(
        await crypto.subtle.verify(
          algorithm,
          pair.publicKey,
          Uint8Array.from(decode(sig), (c) => c.charCodeAt(0)),
          new TextEncoder().encode(header + "." + claims),
        ),
      ).toBe(true);
      return JSON.parse(decode(claims));
    },
  };
}
it("sends a signed APNs alert to the selected sandbox and distinguishes rejection from acceptance", async () => {
  const app = crypto.randomUUID();
  const { privateKey, verify } = await keys(true);
  const raw = JSON.stringify({
    [app]: {
      apns: {
        teamId: "ABCDEFGHIJ",
        keyId: "ABCDEFGHIJ",
        privateKey,
        bundleId: "org.example.demo",
        sandbox: true,
      },
    },
  });
  const f = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(Response.json({ reason: "Unregistered" }, { status: 410 }));
  vi.stubGlobal("fetch", f);
  expect(await nativeState(raw, app, "apns")).toBe("configured");
  expect(await nativeState(raw.replace("BEGIN PRIVATE KEY", "INVALID"), app, "apns")).toBe(
    "invalid",
  );
  expect(await nativeState(raw, app, "fcm")).toBe("missing");
  expect(f).not.toHaveBeenCalled();
  const token = "a".repeat(64);
  expect(await sendNative(raw, app, "apns:" + token, message)).toBe("accepted");
  expect(f.mock.calls[0][0]).toBe("https://api.sandbox.push.apple.com/3/device/" + token);
  const init = f.mock.calls[0][1];
  expect(await verify(init.headers.authorization.slice(7))).toMatchObject({ iss: "ABCDEFGHIJ" });
  expect(init.headers["apns-topic"]).toBe("org.example.demo");
  expect(JSON.parse(init.body).aps.alert).toEqual(message);
  expect(await sendNative(raw, app, "apns:" + token, message)).toBe("device_not_registered");
  expect(f.mock.calls[1][1].headers.authorization).toBe(init.headers.authorization);
});
it("uses a signed Google assertion and treats an ambiguous submission as final", async () => {
  const { privateKey, verify } = await keys(false);
  const app = crypto.randomUUID();
  const raw = JSON.stringify({
    [app]: {
      fcm: {
        projectId: "sample-demo",
        clientEmail: "service@demo.iam.gserviceaccount.com",
        privateKey,
      },
    },
  });
  const f = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: "test-only", expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ name: "projects/demo/messages/1" }))
    .mockResolvedValueOnce(
      Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 }),
    )
    .mockRejectedValueOnce(new Error("network"));
  vi.stubGlobal("fetch", f);
  expect(await nativeState(raw, app, "fcm")).toBe("configured");
  expect(f).not.toHaveBeenCalled();
  const token = "fcm:sample-token-123456";
  expect(await sendNative(raw, app, token, message)).toBe("accepted");
  const assertion = f.mock.calls[0][1].body.get("assertion");
  expect(await verify(assertion)).toMatchObject({
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
  });
  expect(f.mock.calls[1][0]).toBe(
    "https://fcm.googleapis.com/v1/projects/sample-demo/messages:send",
  );
  expect(JSON.parse(f.mock.calls[1][1].body).message.notification).toEqual(message);
  expect(await sendNative(raw, app, token, message)).toBe("device_not_registered");
  expect(await sendNative(raw, app, token, message)).toBe("send_ambiguous");
  expect(f).toHaveBeenCalledTimes(4);
});
it("fails closed when the provider belongs to another app", async () => {
  const f = vi.fn();
  vi.stubGlobal("fetch", f);
  expect(await nativeState("{}", "demo", "apns")).toBe("missing");
  expect(await sendNative("{}", "demo", "apns:" + "b".repeat(64), message)).toBe("failed");
  expect(f).not.toHaveBeenCalled();
});

it("shares provider credentials only with listed projects and keeps each destination distinct", async () => {
  const { projectCredentials } = await import("./provider-bindings");
  const first = crypto.randomUUID(),
    second = crypto.randomUUID(),
    other = crypto.randomUUID();
  const apns = await keys(true),
    fcm = await keys(false);
  const route = { apns: { credential: "STUDIO" }, fcm: { credential: "STUDIO" } };
  const env = {
    NATIVE_PUSH_PROJECTS: JSON.stringify({ [first]: route, [second]: route, [other]: route }),
    PUSH_APNS_STUDIO: JSON.stringify({
      teamId: "ABCDEFGHIJ",
      keyId: "ABCDEFGHIJ",
      privateKey: apns.privateKey,
      sandbox: false,
      targets: { [first]: "com.example.first", [second]: "com.example.second" },
    }),
    PUSH_FCM_STUDIO: JSON.stringify({
      clientEmail: "sender@demo.iam.gserviceaccount.com",
      privateKey: fcm.privateKey,
      targets: { [first]: "example-one", [second]: "example-two" },
    }),
  };
  const f = vi.fn(async (url: string) =>
    url.includes("oauth2")
      ? Response.json({ access_token: "test-only", expires_in: 3600 })
      : url.includes("googleapis")
        ? Response.json({ name: "projects/demo/messages/id" })
        : new Response(null, { status: 200 }),
  );
  vi.stubGlobal("fetch", f);
  for (const provider of ["apns", "fcm"] as const) {
    expect(await nativeState(projectCredentials(env, other, provider), other, provider)).toBe(
      "invalid",
    );
    expect(await nativeState(projectCredentials(env, first, provider), other, provider)).toBe(
      "missing",
    );
    for (const id of [first, second]) {
      const config = projectCredentials(env, id, provider);
      expect(await sendNative(config, id, provider + ":" + "a".repeat(64), message)).toBe(
        "accepted",
      );
    }
  }
  const calls = f.mock.calls as unknown as [string, { headers: Record<string, string> }][];
  expect(calls.slice(0, 2).map(([, init]) => init.headers["apns-topic"])).toEqual([
    "com.example.first",
    "com.example.second",
  ]);
  expect(calls.map(([url]) => url).filter((url) => url.includes("fcm.googleapis.com"))).toEqual([
    "https://fcm.googleapis.com/v1/projects/example-one/messages:send",
    "https://fcm.googleapis.com/v1/projects/example-two/messages:send",
  ]);
});
