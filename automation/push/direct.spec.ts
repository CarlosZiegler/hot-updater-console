import { readFile } from "node:fs/promises";
import { getPlatformProxy } from "wrangler";
import { it, expect, vi } from "vitest";
import { handleFetch, handleQueue, type Env, type QueueJob } from "./index";

async function makeTestKey(apple: boolean) {
  const algorithm = apple
    ? { name: "ECDSA", namedCurve: "P-256" }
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
  const bytes = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  return (
    "-----BEGIN PRIVATE KEY-----\n" +
    btoa(String.fromCharCode(...new Uint8Array(bytes))) +
    "\n-----END PRIVATE KEY-----"
  );
}
it("sends a single account event directly to APNs and FCM with no Expo requests or receipt jobs", async () => {
  const proxy = await getPlatformProxy<{ AUTH_DB: D1Database }>({
    configPath: "auth/wrangler.test.jsonc",
    envFiles: [],
    persist: false,
    remoteBindings: false,
  });
  try {
    const db = proxy.env.AUTH_DB;
    for (const file of ["0001_init", "0002_project_settings", "0003_installations"]) {
      const sql = await readFile("automation/push/migrations/" + file + ".sql", "utf8");
      await db.batch(
        sql
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => db.prepare(s)),
      );
    }
    const appId = crypto.randomUUID();
    const jobs: QueueJob[] = [];
    const env: Env = {
      PUSH_DB: db,
      QUEUE: {
        send: async (body: QueueJob) => {
          jobs.push(body);
        },
      } as unknown as Queue<QueueJob>,
      PUSH_ENABLED: "1",
      PUSH_KEY: btoa("x".repeat(32)),
    };
    const post = (path: string, data: object = {}) =>
      handleFetch(
        new Request("https://push.internal/" + path, {
          method: "POST",
          body: JSON.stringify({ appId, ...data }),
        }),
        env,
      );
    const calls: string[] = [];
    const bodies: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const url = new URL(input);
      calls.push(url.hostname);
      // Cloudflare Workers throw on "error" at the compatibility date of this Worker.
      if (init.redirect !== "manual") throw new TypeError("Invalid redirect value");
      if (typeof init.body === "string") bodies[url.hostname] = JSON.parse(init.body);
      switch (url.hostname) {
        case "oauth2.googleapis.com":
          return Response.json({ access_token: "test-only", expires_in: 3600 });
        case "api.push.apple.com":
          return new Response(null, { status: 200 });
        case "fcm.googleapis.com":
          return Response.json({ name: "projects/demo/messages/id" });
        default:
          throw new Error("Unexpected destination");
      }
    });
    expect((await post("settings", { enabled: true })).status).toBe(409);
    env.NATIVE_PUSH_PROJECTS = JSON.stringify({
      [appId]: {
        apns: {
          teamId: "ABCDEFGHIJ",
          keyId: "ABCDEFGHIJ",
          privateKey: await makeTestKey(true),
          bundleId: "org.example.test",
          sandbox: false,
        },
        fcm: {
          projectId: "test-demo",
          privateKey: await makeTestKey(false),
          clientEmail: "app@test.iam.gserviceaccount.com",
        },
      },
    });
    const status = await (await post("status")).json();
    expect(status).toEqual({
      providers: { apns: "configured", fcm: "configured", expo: false },
      devices: 0,
      recent: [],
      enabled: false,
    });
    expect((await post("settings", { enabled: true })).ok).toBe(true);
    const subject = "example";
    expect(
      (
        await post("register", {
          subject,
          deviceId: "expo",
          provider: "expo",
          token: "ExpoPushToken[abc]",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post("register", {
          subject,
          deviceId: "ios",
          provider: "apns",
          token: "a".repeat(64),
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await post("register", {
          subject,
          deviceId: "android",
          provider: "fcm",
          token: "android-test-token-1234",
        })
      ).ok,
    ).toBe(true);
    expect(calls).toEqual([]);
    await post("send-user", {
      subject,
      requestId: crypto.randomUUID(),
      title: "Demo",
      body: "Update",
      data: { url: "/messages/12", club: "a" },
    });
    expect(jobs).toHaveLength(2);
    await handleQueue(
      {
        messages: jobs
          .splice(0)
          .map((body) => ({ body, ack: vi.fn(), retry: vi.fn(), attempts: 1 })),
      } as unknown as MessageBatch<QueueJob>,
      env,
    );
    expect(calls.sort()).toEqual([
      "api.push.apple.com",
      "fcm.googleapis.com",
      "oauth2.googleapis.com",
    ]);
    expect(jobs).toHaveLength(0);
    const data = { club: "a", url: "/messages/12" };
    expect(bodies["api.push.apple.com"]).toMatchObject({
      aps: { alert: { title: "Demo", body: "Update" } },
      body: data,
    });
    expect(bodies["fcm.googleapis.com"]).toMatchObject({
      message: { data: { body: JSON.stringify(data) } },
    });
    expect(
      await db
        .prepare("SELECT count(*) AS n FROM push_deliveries WHERE state='accepted'")
        .first("n"),
    ).toBe(2);
  } finally {
    vi.unstubAllGlobals();
    await proxy.dispose();
  }
});
