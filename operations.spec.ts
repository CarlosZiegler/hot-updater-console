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
    "0007_managed_accounts",
    "0008_project_icons",
    "0010_second_factor",
    "0011_mcp",
    "0012_mcp_scopes",
    "0013_ci_runs",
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
    expect((await run(owner, { ...input, name: "EXPO_PUBLIC_LABEL" })).status).toBe(400);
    expect((await run(owner, { ...input, kind: "public" })).status).toBe(400);
    expect((await run(owner, { ...input, kind: "credential", name: "SIGNING" })).status).toBe(200);
    const listed = (await (await run(owner, details)).json()) as {
      values: Record<string, unknown>[];
    };
    expect(listed.values).toHaveLength(2);
    for (const entry of listed.values)
      expect(Object.keys(entry).sort()).toEqual(["environment", "kind", "name", "updated"]);
    const storedCredential = await db
      .prepare("SELECT value FROM managed_value WHERE kind='credential'")
      .first<string>("value");
    expect(storedCredential).toMatch(/^v1\./);
    expect(storedCredential).not.toContain(input.value);
    expect(storedCredential).not.toEqual(stored);
    expect(
      (
        await run(owner, {
          ...input,
          kind: "public",
          name: "EXPO_PUBLIC_ENV",
          value: "line1\nline2",
        })
      ).status,
    ).toBe(400);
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
    const secondary = await consoleAuth.handle(
      requestFor(db, owner, config, "/api/auth/apps", {
        action: "createAccount",
        name: "Second",
        slug: "second",
        appleTeamId: "0123456789",
      }),
    );
    expect(secondary.status).toBe(200);
    const { accountId } = (await secondary.json()) as { accountId: string };
    const ownerToken = randomBytes(32).toString("hex");
    expect(
      (
        await run(owner, {
          action: "pair",
          challenge: createHash("sha256").update(ownerToken).digest("hex"),
        })
      ).status,
    ).toBe(200);
    const created = await run(
      "",
      { action: "create", accountId, name: "A", slug: "a" },
      ownerToken,
    );
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    const projects = await run("", { action: "projects", accountId }, ownerToken);
    expect(await projects.json()).toEqual({
      accountId,
      organization: "Second",
      accounts: [
        { id: "o", name: "Demo" },
        { id: accountId, name: "Second" },
      ],
      apps: [{ id, name: "A", slug: "a", role: "admin" }],
    });
    expect((await run("", { action: "projects", accountId }, token)).status).toBe(403);
    expect((await run("", { action: "details", appId: id }, ownerToken)).status).toBe(200);
    expect(
      (await run("", { action: "details", appId: id, accountId: "o" }, ownerToken)).status,
    ).toBe(403);
    expect((await run("", { action: "details", appId: id }, token)).status).toBe(403);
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
