import { readFile } from "node:fs/promises";
import { getPlatformProxy } from "wrangler";
import { expect, it, vi } from "vitest";
import { handleFetch, handleQueue, type Env, type QueueJob } from "./index";
import { managePush, serverPush } from "../../auth/push";

it("allows only explicitly enabled apps and supports generated device IDs, receipts and revocation on local D1", async () => {
  const proxy = await getPlatformProxy<{ AUTH_DB: D1Database }>({
    configPath: "auth/wrangler.test.jsonc",
    envFiles: [],
    persist: false,
    remoteBindings: false,
  });
  try {
    const db = proxy.env.AUTH_DB;
    for (const file of [
      "auth/migrations/0001_identity",
      "auth/migrations/0002_organizations",
      "auth/migrations/0004_apps",
      "auth/migrations/0005_operations",
      "auth/migrations/0006_push",
      "automation/push/migrations/0001_init",
      "automation/push/migrations/0002_project_settings",
      "automation/push/migrations/0003_installations",
    ]) {
      const sql = await readFile(file + ".sql", "utf8");
      await db.batch(
        sql
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => db.prepare(s)),
      );
    }
    const a = crypto.randomUUID(),
      b = crypto.randomUUID();
    await db.batch([
      db.prepare("INSERT INTO organization(id,name,slug,created_at) VALUES ('o','Demo','demo',1)"),
      db
        .prepare(
          "INSERT INTO managed_app VALUES (?,'o','Atlas','atlas',1),(?,'o','Orbit','orbit',1)",
        )
        .bind(a, b),
      db.prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES('u','Demo','demo@example.com',1,1,1)",
      ),
    ]);
    const jobs: QueueJob[] = [];
    const env: Env = {
      PUSH_DB: db,
      QUEUE: {
        send: async (job: QueueJob) => {
          jobs.push(job);
        },
      } as unknown as Queue<QueueJob>,
      PUSH_ENABLED: "1",
      PUSH_KEY: btoa("x".repeat(32)),
    };
    const gateway = {
      AUTH_DB: db,
      PUSH_SERVICE: {
        fetch: (url: string, init: RequestInit) => handleFetch(new Request(url, init), env),
      },
    };
    const issue = async (app: string) =>
      (
        (await (await managePush(gateway, app, "pushCreate", "u", null)).json()) as {
          token: string;
        }
      ).token;
    const first = await issue(a),
      second = await issue(b);
    const post = (key: string, data: unknown) =>
      serverPush(
        gateway,
        new Request("https://example.com/api/auth/push", {
          headers: { "content-type": "application/json", authorization: "Bearer " + key },
          method: "POST",
          body: JSON.stringify(data),
        }),
      );
    const register = { action: "register", provider: "expo", token: "ExpoPushToken[abc123]" };
    expect((await post(first, register)).status).toBe(503);
    expect((await managePush(gateway, a, "pushEnable", "u", null)).ok).toBe(false);
    env.EXPO_PUSH_APPS = a;
    await managePush(gateway, a, "pushEnable", "u", null);
    expect((await post(first, { action: "register", token: register.token })).status).toBe(400);
    env.EXPO_PUSH_APPS = b;
    expect((await post(first, register)).status).toBe(403);
    env.EXPO_PUSH_APPS = a;
    expect((await post(second, register)).status).toBe(503);
    const { deviceId } = (await (await post(first, register)).json()) as { deviceId: string };
    expect(deviceId).toMatch(/^hu_[0-9a-f]{64}$/);
    const send = {
      action: "send",
      to: deviceId,
      title: "Demo",
      body: "Your update is ready",
      data: { url: "/updates/7" },
    };
    const { requestId } = (await (await post(first, send)).json()) as {
      requestId: string;
    };
    expect(requestId).toBeTruthy();
    await post(first, { ...send, requestId });
    expect(jobs).toHaveLength(1);
    expect((await post(first, { ...send, requestId, data: { url: "/updates/8" } })).status).toBe(
      409,
    );
    for (const data of ["/updates/7", { url: 7 }, { "a.b": "x" }, { url: "x".repeat(1100) }])
      expect((await post(first, { ...send, data })).status).toBe(400);
    expect(jobs).toHaveLength(1);
    const receipt = { action: "receipt", requestId };
    expect((await post(second, receipt)).status).toBe(404);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { status: "ok", id: "ticket" } }))
      .mockResolvedValueOnce(Response.json({ data: { ticket: { status: "ok" } } }));
    vi.stubGlobal("fetch", fetchMock);
    async function drain() {
      while (jobs.length) {
        const body = jobs.shift();
        await handleQueue(
          {
            messages: [{ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }],
          } as unknown as MessageBatch<QueueJob>,
          env,
        );
      }
    }
    await drain();
    expect(await (await post(first, receipt)).json()).toMatchObject({
      state: "accepted",
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).data).toEqual({
      url: "/updates/7",
    });
    const userId = "demo-user";
    const phone = "hu_" + crypto.randomUUID(),
      tablet = "hu_" + crypto.randomUUID();
    const registerUser = { ...register, deviceId: phone, userId, token: "ExpoPushToken[phone]" };
    expect(
      (await post(first, { ...registerUser, provider: "apns", token: "a".repeat(64) })).status,
    ).toBe(503);
    expect((await post(first, registerUser)).ok).toBe(true);
    await post(first, { ...registerUser, deviceId: tablet, token: "ExpoPushToken[tablet]" });
    const group = {
      action: "sendUser",
      userId,
      requestId: crypto.randomUUID(),
      title: "Demo",
      body: "Update",
    };
    const deliveries = (await (await post(first, group)).json()) as { deliveries: unknown[] };
    expect(deliveries.deliveries).toHaveLength(2);
    await post(first, group);
    expect(jobs).toHaveLength(2);
    await post(first, { ...registerUser, userId: "new-owner" });
    await post(first, { action: "unregister", deviceId: phone, userId });
    await post(first, { action: "unregister", deviceId: tablet, userId });
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      await (await post(first, { ...group, requestId: crypto.randomUUID() })).json(),
    ).toMatchObject({ deliveries: [] });
    const next = (await (
      await post(first, { ...group, userId: "new-owner", requestId: crypto.randomUUID() })
    ).json()) as { deliveries: unknown[] };
    expect(next.deliveries).toHaveLength(1);
    expect(
      await db
        .prepare("SELECT subject_hash FROM push_devices WHERE device_id=?")
        .bind(phone)
        .first("subject_hash"),
    ).not.toBe("new-owner");
    await post(first, send);
    await managePush(gateway, a, "pushPause", "u", null);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await post(first, { action: "unregister", deviceId })).ok).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    await proxy.dispose();
  }
});
