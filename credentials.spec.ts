import consoleAuth from "./console.auth";
import { expect, it } from "vitest";
import { getAppContext, selectAccount, type AppContext } from "./auth/apps";
import { handleCredentials } from "./auth/credentials";
import { openLocalDatabase, testEnv, testSession, requestFor } from "./auth.test-helpers";

it("scopes external references and project selections to current organization administrators", async () => {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0003_rate_limit",
    "0004_apps",
    "0007_managed_accounts",
    "0009_credentials",
    "0010_second_factor",
  );
  try {
    const owner = await testSession(db, "owner");
    const guestCookie = await testSession(db, "guest");
    await db.batch([
      db.prepare(
        "INSERT INTO organization(id,name,slug,created_at) VALUES ('a','Studio','studio',1),('b','Lab','lab',1)",
      ),
      db.prepare(
        "INSERT INTO project VALUES ('shared','a','Studio','https://console.example.com')",
      ),
      db.prepare("INSERT INTO managed_account VALUES ('b','a','shared',NULL)"),
      db.prepare(
        "INSERT INTO member VALUES ('a1','a','owner','owner',1),('b1','b','owner','admin',1)",
      ),
      db.prepare(
        "INSERT INTO managed_app VALUES ('one','a','Atlas','atlas',1),('two','b','Beta','beta',1)",
      ),
      db.prepare("INSERT INTO managed_app_member VALUES ('one','guest','admin',1)"),
    ]);
    const context = (await getAppContext(db, testEnv.BETTER_AUTH_URL, "owner"))!;
    const other = selectAccount(context, "b")!;
    const guest = (await getAppContext(db, testEnv.BETTER_AUTH_URL, "guest"))!;
    const call = (
      body: Record<string, unknown>,
      scope: AppContext = context,
      account = scope.organizationId,
    ) => {
      const request = requestFor(db, owner, {}, "/api/auth/credentials?account=" + account, body);
      return handleCredentials(request, scope);
    };
    const list = { action: "list" };
    const request = (cookie: string) =>
      requestFor(
        db,
        cookie,
        {
          HOT_UPDATER_MANAGED_APPS: "1",
          HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
          HOT_UPDATER_CONSOLE_PROJECT_ID: "shared",
        },
        "/api/auth/credentials?account=a",
        list,
      );
    expect((await consoleAuth.handle(request(""))).status).toBe(401);
    expect((await consoleAuth.handle(request(guestCookie))).status).toBe(403);
    expect((await consoleAuth.handle(request(owner))).status).toBe(200);
    const foreign = request(owner);
    foreign.headers.set("origin", "https://unrelated.example.com");
    expect((await consoleAuth.handle(foreign)).status).toBe(403);
    const cli = request(owner);
    cli.headers.set("authorization", "Bearer example");
    expect((await consoleAuth.handle(cli)).status).toBe(403);
    expect((await call(list, guest)).status).toBe(403);
    expect((await call(list, context, "b")).status).toBe(403);
    const add = {
      action: "add",
      kind: "appleTeam",
      label: "Team A",
      reference: "ABCDEF1234",
      team: null,
    };
    expect((await call(add, guest)).status).toBe(403);
    expect((await call({ ...add, password: "do not store" })).status).toBe(400);
    expect(
      (await call({ ...add, kind: "keystore", reference: "-----BEGIN PRIVATE KEY-----" })).status,
    ).toBe(400);
    expect(
      (await call({ ...add, kind: "googlePlay", reference: "https://example.com" })).status,
    ).toBe(400);
    const one = await call(add);
    expect(one.status).toBe(200);
    expect(one.headers.get("cache-control")).toBe("no-store");
    const items = async (response: Response) =>
      ((await response.json()) as { entries: { id: string; label: string }[] }).entries;
    const teamA = (await items(one))[0].id;
    expect((await call(add)).status).toBe(409);
    const teamB = (
      await items(await call({ ...add, label: "Team B", reference: "ABCDEF5678" }))
    ).find((team) => team.label === "Team B")!.id;
    expect(await items(await call(list, other))).toEqual([]);
    const profile = {
      ...add,
      kind: "profile",
      team: teamA,
      label: "Release",
      reference: "op://Builds/Atlas profile",
    };
    expect((await call(profile, other)).status).toBe(409);
    const id = (await items(await call(profile))).find((entry) => entry.label === "Release")!.id;
    const assign = { action: "assign", appId: "one", kind: "appleTeam", previous: null, id: teamB };
    expect((await call({ ...assign, appId: "two" })).status).toBe(409);
    expect((await call({ ...assign, appId: "two" }, other)).status).toBe(409);
    expect((await call(assign)).status).toBe(200);
    const assignProfile = { ...assign, kind: "profile", id };
    expect((await call(assignProfile)).status).toBe(409);
    expect((await call({ ...assign, id: teamA })).status).toBe(409);
    expect((await call({ ...assign, id: teamA, previous: teamB })).status).toBe(200);
    expect((await call(assignProfile)).status).toBe(200);
    expect((await call({ ...assign, previous: teamA })).status).toBe(409);
    expect((await call({ action: "remove", id })).status).toBe(409);
    expect((await call({ ...assignProfile, id: null, previous: id })).status).toBe(200);
    expect((await call({ ...assign, id: null, previous: teamA })).status).toBe(200);
    expect((await call({ action: "remove", id: teamA })).status).toBe(409);
    expect((await call({ action: "remove", id })).status).toBe(200);
    expect((await call({ action: "remove", id: teamA })).status).toBe(200);
    const local = { ...add, kind: "keystore", reference: "local://upload-key", label: "Android" };
    expect((await call(local)).status).toBe(200);
    await db.prepare("DELETE FROM member WHERE id='a1'").run();
    expect((await call(list)).status).toBe(403);
    expect((await call({ action: "remove", id: teamB })).status).not.toBe(200);
  } finally {
    await dispose();
  }
});
