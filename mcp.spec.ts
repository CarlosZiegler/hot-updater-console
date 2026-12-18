import { createHash, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { openLocalDatabase, testSession, requestFor } from "./auth.test-helpers";
import consoleAuth from "./console.auth";

async function setup() {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0003_rate_limit",
    "0004_apps",
    "0005_operations",
    "0006_push",
    "0007_managed_accounts",
    "0008_project_icons",
    "0009_credentials",
    "0010_second_factor",
    "0011_mcp",
    "0012_mcp_scopes",
    "0013_ci_runs",
  );
  try {
    const owner = await testSession(db, "owner");
    const guest = await testSession(db, "guest");
    const config = {
      HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
      HOT_UPDATER_CONSOLE_PROJECT_ID: "shared",
      HOT_UPDATER_MANAGED_APPS: "1",
    };
    await db.batch([
      db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('o','Demo','demo',1)"),
      db.prepare("INSERT INTO project VALUES ('shared','o','Demo','https://console.example.com')"),
      db.prepare("INSERT INTO member VALUES ('m','o','owner','owner',1)"),
      db.prepare("INSERT INTO managed_app VALUES ('a','o','A','a',1),('b','o','B','b',1)"),
      db.prepare("INSERT INTO managed_app_member VALUES ('a','guest','viewer',1)"),
      db.prepare(
        "INSERT INTO managed_build VALUES ('a','1','ios','1.2','beta','local',1,NULL),('b','2','ios','private','beta','local',2,NULL)",
      ),
      db.prepare("INSERT INTO managed_activity VALUES ('s','a','submit','completed',1,'guest')"),
      db.prepare(
        "INSERT INTO managed_value VALUES ('a','production','PRIVATE','secret','sensitive',1)",
      ),
    ]);
    const path = "/api/auth/mcp";
    const browser = (body: Record<string, unknown>, cookie = guest) =>
      consoleAuth.handle(requestFor(db, cookie, config, path, { accountId: "o", ...body }));
    const client = (token: string, body: Record<string, unknown>) => {
      const request = requestFor(db, "", config, path, body);
      request.headers.delete("origin");
      request.headers.set("authorization", "Bearer " + token);
      return consoleAuth.handle(request);
    };
    function pair(issued = Date.now()) {
      const token = "hu_mcp_" + randomBytes(32).toString("hex");
      const code =
        issued +
        "-" +
        createHash("sha256")
          .update("pair:" + issued + ":" + token)
          .digest("hex")
          .slice(0, 32);
      const approve = { action: "approve", appId: "a", code };
      const exchange = () => client(token, { action: "exchange", issued });
      const read = () => client(token, { action: "read" });
      return { token, approve, exchange, read };
    }
    return { db, dispose, owner, guest, browser, client, path, config, pair };
  } catch (error) {
    await dispose();
    throw error;
  }
}

it("requires browser approval and current access for read-only project connections", async () => {
  const { db, dispose, owner, guest, browser, client, path, config, pair } = await setup();
  try {
    await db
      .prepare(`INSERT INTO console_second_factor
        (user_id,id,encrypted_seed,recovery_hashes,setup_until,revision)
        VALUES ('guest','factor','synthetic','[]',0,'v1')`)
      .run();
    const p = pair();
    expect((await browser(p.approve)).status).toBe(403);
    await db.prepare("DELETE FROM console_second_factor WHERE user_id='guest'").run();
    const crossOrigin = requestFor(db, guest, config, path, { ...p.approve, accountId: "o" });
    crossOrigin.headers.set("origin", "https://other.example.com");
    expect((await consoleAuth.handle(crossOrigin)).status).toBe(403);
    expect((await p.exchange()).status).toBe(403);
    expect((await browser(p.approve, "")).status).toBe(403);
    expect((await browser({ ...p.approve, accountId: "other" })).status).toBe(403);
    expect((await browser({ ...p.approve, appId: "b" })).status).toBe(403);
    expect((await browser(pair(Date.now() - 181000).approve)).status).toBe(403);
    expect((await browser(p.approve)).status).toBe(200);
    expect((await browser(p.approve)).status).toBe(403);
    expect((await p.read()).status).toBe(403);
    expect((await p.exchange()).status).toBe(200);
    expect((await p.exchange()).status).toBe(403);
    expect((await client(p.token, { action: "read", appId: "b" })).status).toBe(403);
    expect((await client(p.token, { action: "set" })).status).toBe(403);
    expect(
      (await client("hu_cli_" + randomBytes(32).toString("hex"), { action: "read" })).status,
    ).toBe(403);
    const response = await p.read();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      asOf: expect.any(String),
      apple: [],
      project: { name: "A", slug: "a", expires: expect.any(Number) },
      builds: [
        {
          version: "1.2",
          platform: "ios",
          channel: "beta",
          source: "local",
          created: 1,
          cache: null,
        },
      ],
      activity: [{ action: "submit", state: "completed", created: 1 }],
    });
    const data = (await (await browser({ action: "list" })).json()) as {
      connections: { id: string }[];
    };
    expect(data.connections).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain(p.token);
    expect(JSON.stringify(data)).not.toContain(p.approve.code);
    const revoke = { action: "revoke", id: data.connections[0].id };
    expect((await browser(revoke, owner)).status).toBe(403);
    expect((await browser(revoke)).status).toBe(200);
    expect((await p.read()).status).toBe(403);
    expect((await browser(p.approve)).status).toBe(403);
    async function connect() {
      const next = pair();
      expect((await browser(next.approve)).status).toBe(200);
      expect((await next.exchange()).status).toBe(200);
      return next;
    }
    const logout = await connect();
    expect((await client(logout.token, { action: "logout" })).status).toBe(200);
    expect((await logout.read()).status).toBe(403);
    const expired = await connect();
    await db.prepare("UPDATE managed_mcp SET expires_at=1").run();
    expect((await expired.read()).status).toBe(403);
    const removed = await connect();
    await db.prepare("DELETE FROM managed_app_member WHERE user_id='guest'").run();
    expect((await removed.read()).status).toBe(403);
  } finally {
    await dispose();
  }
});

it("checks dynamic project access, origin and selected scope on every directory read", async () => {
  const { db, dispose, owner, browser, client, pair } = await setup();
  try {
    await db.batch([
      db.prepare(
        "INSERT INTO organization(id,name,slug,created_at) VALUES ('n','North','north',1),('z','Outside','outside',1)",
      ),
      db.prepare(
        "INSERT INTO managed_account(organization_id,host_organization_id,host_project_id) VALUES ('n','o','shared')",
      ),
      db.prepare(
        "INSERT INTO managed_app VALUES ('c','n','Another A','a',1),('d','z','Outside','a',1)",
      ),
      db.prepare(
        "INSERT INTO managed_app_member VALUES ('c','guest','viewer',1),('d','guest','admin',1)",
      ),
      db.prepare(
        "INSERT INTO managed_build VALUES ('c','3','ios','3.0','beta','local',3,NULL),('d','4','ios','hidden','beta','local',4,NULL)",
      ),
      db.prepare("INSERT INTO managed_activity VALUES ('n','c','submit','failed',2,'guest')"),
    ]);
    const org = pair(),
      global = pair();
    const approve = (p: ReturnType<typeof pair>, scope: string) => ({
      action: "approve",
      scope,
      code: p.approve.code,
    });
    expect((await browser({ ...global.approve, scope: "global" })).status).toBe(403);
    expect((await browser(approve(global, "all"))).status).toBe(403);
    expect((await browser(approve(global, "global"))).status).toBe(200);
    expect((await browser(global.approve)).status).toBe(403);
    expect((await browser(approve(org, "organization"))).status).toBe(200);
    expect(await (await org.exchange()).json()).toMatchObject({
      scope: "organization",
      organization: "Demo",
    });
    expect(await (await global.exchange()).json()).toMatchObject({ scope: "global" });
    const read = async (p: ReturnType<typeof pair>) =>
      (await p.read()).json() as Promise<{
        apps: { organization: string; slug: string }[];
        builds: { version: string }[];
      }>;
    expect((await read(org)).apps.map((a) => a.organization)).toEqual(["demo"]);
    const all = await read(global);
    expect(all.apps.map((a) => a.organization)).toEqual(["demo", "north"]);
    expect(all.builds.map((b) => b.version)).toEqual(["3.0", "1.2"]);
    expect(JSON.stringify(all)).not.toMatch(/hidden|sensitive|private|guest|token|digest/);
    const filter = { action: "read", organization: "north", project: "a" };
    expect((await client(org.token, filter)).status).toBe(403);
    expect((await client(global.token, { action: "read", project: "a" })).status).toBe(403);
    expect(await (await client(global.token, filter)).json()).toMatchObject({
      activity: [{ organization: "north", project: "a", state: "failed" }],
      builds: [{ version: "3.0" }],
    });
    await db.prepare("INSERT INTO managed_app_member VALUES ('b','guest','viewer',1)").run();
    expect((await read(org)).apps.map((a) => a.slug)).toEqual(["a", "b"]);
    await db.prepare("DELETE FROM managed_app_member WHERE app_id='a'").run();
    expect((await read(global)).builds.map((b) => b.version)).toEqual(["3.0", "private"]);
    const list = async (accountId: string) =>
      (await browser({ action: "list", accountId })).json() as Promise<{
        connections: { id: string; scope: string }[];
      }>;
    expect((await list("o")).connections).toHaveLength(2);
    const north = (await list("n")).connections;
    expect(north).toHaveLength(1);
    expect(north[0].scope).toBe("global");
    const revoke = { action: "revoke", id: north[0].id };
    expect((await browser(revoke, owner)).status).toBe(403);
    expect((await browser({ ...revoke, accountId: "n" })).status).toBe(200);
    expect((await global.read()).status).toBe(403);
    expect((await org.read()).status).toBe(200);
    expect((await client(org.token, { action: "logout" })).status).toBe(200);
    expect((await org.read()).status).toBe(403);
  } finally {
    await dispose();
  }
});

it("projects only authorized Apple fields and CI measurements into a global grant", async () => {
  const { db, dispose, config, pair, browser } = await setup();
  try {
    Object.assign(config, { RELEASE_DB: db, MANAGED_APPLE_PROJECT: "a" });
    const checkedAt = Date.now();
    const apple = {
      checkedAt,
      build: "7",
      activeInternalBuild: "6",
      version: "2.0",
      delivery: "processing",
      selection: "none",
      storeState: null,
    };
    await db.batch([
      db.prepare("CREATE TABLE apple_release(project_id TEXT PRIMARY KEY, summary TEXT)"),
      db
        .prepare("INSERT INTO apple_release VALUES ('shared',?),('b',?)")
        .bind(
          JSON.stringify({ app: "Pomina", apple: { ...apple, secret: "private" } }),
          JSON.stringify({ apple: { ...apple, build: "8" } }),
        ),
      db.prepare("INSERT INTO managed_ci_run VALUES ('s',42,1,2)"),
    ]);
    const p = pair();
    expect(
      (await browser({ action: "approve", code: p.approve.code, scope: "global" })).status,
    ).toBe(200);
    expect((await p.exchange()).status).toBe(200);
    const data = (await (await p.read()).json()) as { apple: unknown[] };
    expect(data.apple).toEqual([{ organization: "demo", project: "a", ...apple }]);
    expect(data).toMatchObject({
      activity: [{ durationSeconds: 42, cacheHits: 1, cacheTasks: 2 }],
    });
    await db
      .prepare("UPDATE apple_release SET summary=? WHERE project_id='shared'")
      .bind(JSON.stringify({ app: "Another app", apple }))
      .run();
    expect(await (await p.read()).json()).toMatchObject({ apple: [] });
  } finally {
    await dispose();
  }
});
