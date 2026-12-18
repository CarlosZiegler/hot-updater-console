import { expect, it } from "vitest";
import { openLocalDatabase, testSession, requestFor } from "./auth.test-helpers";
import consoleAuth from "./console.auth";

it("keeps personal settings, sign-in methods and sessions private and enforces the second factor across the console", async () => {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0003_rate_limit",
    "0004_apps",
    "0005_operations",
    "0007_managed_accounts",
    "0008_project_icons",
    "0009_credentials",
    "0010_second_factor",
    "0011_mcp",
    "0012_mcp_scopes",
  );
  try {
    const owner = await testSession(db, "owner");
    await testSession(db, "guest");
    const config = {
      HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
      HOT_UPDATER_CONSOLE_PROJECT_ID: "shared",
      HOT_UPDATER_MANAGED_APPS: "1",
      GITHUB_CLIENT_ID: "test-id",
      GITHUB_CLIENT_SECRET: "test-secret",
    };
    const profile = "/api/auth/profile";
    const req = (body?: Record<string, unknown>, url = profile) =>
      requestFor(db, owner, config, url, body);
    const run = (body?: Record<string, unknown>, url = profile) =>
      consoleAuth.handle(req(body, url));
    await db.batch([
      db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('o','Demo','demo',1)"),
      db.prepare("INSERT INTO project VALUES ('shared','o','Demo','https://console.example.com')"),
      db.prepare("INSERT INTO member VALUES ('m','o','owner','owner',1)"),
      db.prepare(
        "INSERT INTO account(id,account_id,user_id,provider_id,created_at,updated_at,access_token) VALUES ('1','a','owner','github',1,1,'private-token')",
      ),
      db
        .prepare(
          "INSERT INTO session(id,token,user_id,expires_at,created_at,updated_at) VALUES ('other','private-token','owner',?,1,1)",
        )
        .bind(Date.now() + 3600000),
    ]);
    expect((await consoleAuth.handle(requestFor(db, "", config, profile))).status).toBe(401);
    const bad = req({ action: "save", name: "Guest" });
    bad.headers.set("origin", "https://elsewhere.example");
    expect((await consoleAuth.handle(bad)).status).toBe(403);
    const result = await run({ action: "save", name: " Robin ", image: null });
    expect(result.status).toBe(200);
    const snapshot = await result.text();
    expect(snapshot).not.toContain("private-token");
    expect(snapshot).not.toContain("guest");
    expect(JSON.parse(snapshot)).toMatchObject({
      user: { name: "Robin" },
      methods: [
        { provider: "github", linked: true, removable: false },
        { provider: "google", linked: false },
      ],
    });
    expect(
      (await run({ action: "save", name: "Robin", image: "https://tracker.example/" })).status,
    ).toBe(400);
    expect((await run({ action: "unlink", provider: "github" })).status).toBe(400);
    const linked = await run({ action: "link", provider: "google" });
    expect(linked.status).toBe(200);
    expect(((await linked.json()) as { url: string }).url).toMatch(
      /^https:\/\/accounts\.google\.com\//,
    );
    for (const id of ["guest", "owner"])
      expect((await run({ action: "revoke", id })).status).toBe(400);
    expect((await run({ action: "revokeOthers" })).status).toBe(200);
    expect(
      await db
        .prepare("SELECT id FROM session ORDER BY id")
        .all()
        .then((r) => r.results),
    ).toEqual([{ id: "guest" }, { id: "owner" }]);
    await db
      .prepare(
        "INSERT INTO console_second_factor(user_id,id,encrypted_seed,recovery_hashes,setup_until,revision) VALUES ('owner','fixture','unused','[]',0,'v1')",
      )
      .run();
    expect(await consoleAuth.getAccess(req())).toEqual({
      status: "forbidden",
      principal: { email: "", requiresSecondFactor: true },
    });
    for (const [route, body] of [
      ["profile", undefined],
      ["get-session", undefined],
      ["apps", undefined],
      ["credentials?account=o", undefined],
      ["operations", { action: "details", appId: "a" }],
      ["mcp", { action: "list", accountId: "o" }],
    ] as const) {
      const response = await run(body, "/api/auth/" + route);
      expect([401, 403], route).toContain(response.status);
    }
    await db
      .prepare(
        "INSERT INTO console_second_factor_session(session_id,factor_id) VALUES ('owner','fixture')",
      )
      .run();
    expect((await run()).status).toBe(200);
    expect((await consoleAuth.getAccess(req())).status).toBe("authorized");
  } finally {
    await dispose();
  }
});
