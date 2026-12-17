import { expect, it } from "vitest";
import { openLocalDatabase, testSession, requestFor } from "./auth.test-helpers";
import consoleAuth from "./console.auth";
import { createHash, randomBytes } from "node:crypto";

it("keeps app data, secrets, CLI and the legacy backend scoped to current access", async () => {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0003_rate_limit",
    "0004_apps",
    "0005_operations",
  );
  try {
    const owner = await testSession(db, "owner"),
      guest = await testSession(db, "guest");
    const config = {
      HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
      HOT_UPDATER_CONSOLE_PROJECT_ID: "shared",
      HOT_UPDATER_MANAGED_APPS: "1",
      PROJECT_VAULT_KEY: randomBytes(32).toString("base64"),
    };
    const run = (cookie: string, body: Record<string, unknown>, token?: string) => {
      const req = requestFor(db, cookie, config, "/api/auth/operations", body);
      if (token) req.headers.set("authorization", "Bearer " + token);
      return consoleAuth.handle(req);
    };
    await db.batch([
      db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('o','Demo','demo',1)"),
      db.prepare("INSERT INTO project VALUES ('shared','o','Demo','https://console.example.com')"),
      db.prepare("INSERT INTO member VALUES ('m','o','owner','owner',1)"),
      db.prepare("INSERT INTO managed_app VALUES ('a','o','A','a',1),('b','o','B','b',1)"),
      db.prepare("INSERT INTO managed_app_member VALUES ('a','guest','viewer',1)"),
    ]);
    const details = { action: "details", appId: "a" };
    expect((await consoleAuth.getAccess(requestFor(db, guest, config))).status).toBe("forbidden");
    expect((await run(guest, details)).status).toBe(200);
    expect((await run(guest, { ...details, appId: "b" })).status).toBe(403);
    const input = {
      action: "set",
      appId: "a",
      environment: "preview",
      kind: "secret",
      name: "TEST_KEY",
      value: "sensitive-demo",
    };
    expect((await run(guest, input)).status).toBe(403);
    expect((await run(owner, input)).status).toBe(200);
    expect(await (await run(owner, details)).text()).not.toContain(input.value);
    const stored = await db.prepare("SELECT value FROM managed_value").first<string>("value");
    expect(stored).toMatch(/^v1\./);
    expect(
      (await run(owner, { ...input, kind: "public", name: "EXPO_PUBLIC_LABEL", value: "Hello" }))
        .status,
    ).toBe(200);
    const token = randomBytes(32).toString("hex");
    expect(
      (
        await run(guest, {
          action: "pair",
          challenge: createHash("sha256").update(token).digest("hex"),
        })
      ).status,
    ).toBe(200);
    const pull = { action: "pull", environment: "preview", appId: "a" };
    expect((await run("", pull, token)).status).toBe(403);
    await db.prepare("UPDATE managed_app_member SET role='developer'").run();
    expect(await (await run("", pull, token)).json()).toEqual({
      values: [{ name: "EXPO_PUBLIC_LABEL", value: "Hello" }],
    });
    expect((await run("", { action: "submit", appId: "a" }, token)).status).toBe(403);
    await db.prepare("DELETE FROM managed_app_member").run();
    expect((await run("", details, token)).status).toBe(403);
  } finally {
    await dispose();
  }
});
