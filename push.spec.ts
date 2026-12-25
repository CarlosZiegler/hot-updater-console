import { expect, it } from "vitest";
import { openLocalDatabase, testSession, requestFor } from "./auth.test-helpers";
import consoleAuth from "./console.auth";

it("scopes push requests by server key and cannot release private content or a different app's data", async () => {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0003_rate_limit",
    "0004_apps",
    "0005_operations",
    "0006_push",
    "0007_managed_accounts",
    "0008_project_icons",
    "0010_second_factor",
    "0011_mcp",
    "0012_mcp_scopes",
  );
  try {
    const owner = await testSession(db, "owner"),
      member = await testSession(db, "member");
    await db.batch([
      db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('o','Demo','demo',1)"),
      db.prepare("INSERT INTO project VALUES ('shared','o','Demo','https://console.example.com')"),
      db.prepare("INSERT INTO member VALUES ('m','o','owner','owner',1)"),
      db.prepare(
        "INSERT INTO managed_app VALUES ('a','o','Atlas','atlas',1),('b','o','Other','other',1)",
      ),
      db.prepare("INSERT INTO managed_app_member VALUES ('a','member','viewer',1)"),
    ]);
    const calls: unknown[] = [];
    const config = {
      HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
      HOT_UPDATER_CONSOLE_PROJECT_ID: "shared",
      HOT_UPDATER_MANAGED_APPS: "1",
      GENERIC_PUSH_ONLY: "a",
      PUSH_SERVICE: {
        fetch: async (url: string, init: RequestInit) => {
          calls.push(JSON.parse(String(init.body)));
          return Response.json(
            url.endsWith("/status")
              ? {
                  enabled: true,
                  devices: 1,
                  recent: [{ state: "queued", id: "demo", created: 1, token: "private" }],
                }
              : { token: "private" },
          );
        },
      },
    };
    const run = (cookie: string, action: string, appId = "a") =>
      consoleAuth.handle(
        requestFor(db, cookie, config, "/api/auth/operations", {
          action,
          appId,
          deviceId: "device",
        }),
      );
    const post = (key: string, extra: Record<string, string> = {}) => {
      const request = requestFor(db, "", config, "/api/auth/push", {
        action: "send",
        title: "private",
        body: "private",
        data: { url: "private" },
        deviceId: "device",
        requestId: crypto.randomUUID(),
        ...extra,
      });
      request.headers.delete("origin");
      request.headers.set("authorization", "Bearer " + key);
      return consoleAuth.handle(request);
    };
    expect((await run(member, "pushCreate")).status).toBe(403);
    expect((await run(member, "pushTest")).status).toBe(403);
    expect((await run(member, "pushStatus", "b")).status).toBe(403);
    const { token } = (await (await run(owner, "pushCreate")).json()) as { token: string };
    expect(token).toMatch(/^hu_push_/);
    expect(await db.prepare("SELECT digest FROM managed_push_key").first("digest")).not.toEqual(
      token,
    );
    expect((await post(token, { appId: "b" })).status).toBe(400);
    expect(calls).toHaveLength(0);
    const sent = await post(token);
    expect(sent.status).toBe(202);
    expect(await sent.text()).not.toContain("private");
    expect(calls[0]).toMatchObject({ appId: "a", title: "Pomina" });
    expect(JSON.stringify(calls)).not.toContain("private");
    const status = await (await run(member, "pushStatus")).text();
    expect(status).not.toContain("private");
    expect(status).not.toContain(token);
    const next = (await (await run(owner, "pushCreate")).json()) as { token: string };
    expect((await post(token)).status).toBe(403);
    expect((await post(next.token)).status).toBe(202);
    expect((await run(owner, "pushRevoke")).status).toBe(200);
    expect((await post(next.token)).status).toBe(403);
  } finally {
    await dispose();
  }
});
