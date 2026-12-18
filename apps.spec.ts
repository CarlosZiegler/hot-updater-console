import { describe, expect, it } from "vitest";
import { openLocalDatabase, requestFor, testEnv, testSession } from "./auth.test-helpers";
import consoleAuth, { getManagedAppContext } from "./console.auth";
import { createApp, getAppContext, lookupApp, readApps, type AppsResponse } from "./auth/apps";

const host = {
  HOT_UPDATER_MANAGED_APPS: "1",
  HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
  HOT_UPDATER_CONSOLE_PROJECT_ID: "shared",
  HOT_UPDATER_CONSOLE_ALLOWED_EMAILS: "owner@example.com",
  HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS: "",
  GITHUB_CLIENT_ID: "test-client",
  GITHUB_CLIENT_SECRET: "test-secret",
};

const setup = async () => {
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
    "0013_ci_runs",
  );
  try {
    const owner = await testSession(db, "owner");
    const guest = await testSession(db, "guest");
    const another = await testSession(db, "another");
    const unverified = await testSession(db, "unverified", false);
    const otherProvider = await testSession(db, "other-provider");
    await db.batch([
      db.prepare(`INSERT INTO organization (id, name, slug, created_at)
        VALUES ('a','Studio','studio',1),('b','Other','other',1)`),
      db.prepare(`INSERT INTO project (id, organization_id, name, url)
        VALUES ('shared','a','Shared','https://console.example.com')`),
      db.prepare(`INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES ('owner-a','a','owner','owner',1), ('guest-b','b','guest','admin',1)`),
      db.prepare(`INSERT INTO managed_app (id, organization_id, name, slug, created_at)
        VALUES ('atlas','a','Atlas','atlas',1), ('orbit','a','Orbit','orbit',1),
               ('beta','b','Beta','beta',1)`),
      db.prepare(`INSERT INTO account (id, provider_id, account_id, user_id, created_at, updated_at)
        SELECT id,'github',id,id,1,1 FROM user WHERE id <> 'other-provider'`),
    ]);
    const request = (cookie: string, body?: Record<string, unknown>, overrides = {}) =>
      requestFor(db, cookie, { ...host, ...overrides }, "/api/auth/apps", body);
    const call = (cookie: string, body?: Record<string, unknown>, overrides = {}) =>
      consoleAuth.handle(request(cookie, body, overrides));
    const read = async (cookie: string, body?: Record<string, unknown>) => {
      const response = await call(cookie, body);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      return (await response.json()) as AppsResponse;
    };
    const invite = async (role = "viewer", appId = "atlas", email = "guest@example.com") => {
      const state = await read(owner, { action: "invite", appId, email, role });
      return state.apps.find((app) => app.id === appId)!.invitations[0]!.id;
    };
    return {
      db,
      dispose,
      owner,
      guest,
      another,
      unverified,
      otherProvider,
      call,
      request,
      read,
      invite,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
};

describe("Managed apps", () => {
  it("requires the feature, registered host, verified session and same-origin JSON writes", async () => {
    const { call, dispose, request, owner, guest, unverified, otherProvider } = await setup();
    try {
      expect((await call(owner, undefined, { HOT_UPDATER_MANAGED_APPS: undefined })).status).toBe(
        404,
      );
      expect(
        (await call(owner, undefined, { HOT_UPDATER_CONSOLE_PROJECT_ID: "elsewhere" })).status,
      ).toBe(404);
      expect(
        (await call(owner, undefined, { BETTER_AUTH_URL: "https://other.example.com" })).status,
      ).toBe(403);
      expect((await call("")).status).toBe(401);
      for (const user of [guest, unverified, otherProvider]) {
        expect((await call(user)).status).toBe(403);
      }
      const create = { action: "create", name: "Beta", slug: "beta" };
      const form = request(owner, create);
      form.headers.set("content-type", "text/plain");
      expect((await consoleAuth.handle(form)).status).toBe(403);
      const crossOrigin = request(owner, create);
      crossOrigin.headers.set("origin", "https://other.example.com");
      expect((await consoleAuth.handle(crossOrigin)).status).toBe(403);
    } finally {
      await dispose();
    }
  });

  it("lets owners create unique app slugs within the host organization only", async () => {
    const { owner, guest, call, read, dispose } = await setup();
    try {
      const body = { action: "create", name: " Beta ", slug: "beta", organizationId: "b" };
      expect((await call(guest, body)).status).toBe(403);
      for (const slug of ["", "New", "a--b", "foo/", "a".repeat(49)]) {
        expect((await call(owner, { ...body, slug })).status).toBe(400);
      }
      expect((await call(owner, { ...body, name: " " })).status).toBe(400);
      const result = await read(owner, body);
      expect(result).toMatchObject({ organization: "Studio", canCreate: true, userId: "owner" });
      expect(result.apps.map((app) => app.name)).toEqual(["Atlas", "Beta", "Orbit"]);
      expect(result.apps[1]).toMatchObject({
        slug: "beta",
        role: "admin",
        members: [{ userId: "owner", role: "admin", inherited: true }],
      });
      expect(result.apps[1]!.id).not.toBe("beta");
      expect((await call(owner, body)).status).toBe(409);
    } finally {
      await dispose();
    }
  });

  it("binds grants to a verified recipient and app without granting legacy access", async () => {
    const { db, owner, guest, another, invite, call, request, read, dispose } = await setup();
    try {
      const id = await invite("viewer", "atlas", "Guest@Example.COM");
      expect((await read(guest)).pending).toMatchObject([{ id, appId: "atlas", role: "viewer" }]);
      const accept = { action: "accept", invitationId: id, appId: "orbit", role: "admin" };
      expect((await call(another, accept)).status).toBe(403);
      const state = await read(guest, accept);
      expect(state).toMatchObject({
        canCreate: false,
        userId: "guest",
        pending: [],
        apps: [{ id: "atlas", role: "viewer", members: [], invitations: [] }],
      });
      expect((await call(guest, accept)).status).toBe(403);
      expect((await consoleAuth.getAccess(request(guest))).status).toBe("forbidden");
      expect((await consoleAuth.getAccess(request(owner))).status).toBe("authorized");
      expect(await db.prepare("SELECT * FROM project_member").first()).toBeNull();
      expect(
        await db
          .prepare("SELECT * FROM member WHERE organization_id='a' AND user_id='guest'")
          .first(),
      ).toBeNull();
      const context = (await getManagedAppContext(request(guest)))!;
      expect(await lookupApp(context, "atlas")).toMatchObject({ role: "viewer" });
      expect(await lookupApp(context, "orbit")).toBeNull();
      expect(await lookupApp(context, "beta")).toBeNull();
      expect(await lookupApp(context, "atlas", "developer")).toBeNull();
      expect(
        (
          await call(guest, {
            action: "invite",
            appId: "atlas",
            email: "another@example.com",
            role: "admin",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(owner, {
            action: "invite",
            appId: "atlas",
            email: "guest@example.com",
            role: "publisher",
          })
        ).status,
      ).toBe(409);
    } finally {
      await dispose();
    }
  });

  it("checks the live role for browser and CLI operations and protects inherited grants", async () => {
    const { db, owner, guest, invite, call, read, dispose } = await setup();
    try {
      await read(guest, { action: "accept", invitationId: await invite("developer") });
      const context = (await getAppContext(db, testEnv.BETTER_AUTH_URL, "guest"))!;
      expect(await lookupApp(context, "atlas", "developer")).toMatchObject({ role: "developer" });
      expect(await lookupApp(context, "atlas", "publisher")).toBeNull();
      const change = { action: "role", appId: "atlas", role: "publisher", userId: "guest" };
      expect((await call(owner, { ...change, role: "owner" })).status).toBe(400);
      expect((await call(owner, { ...change, appId: "orbit" })).status).toBe(403);
      await read(owner, change);
      expect(await lookupApp(context, "atlas", "publisher")).toMatchObject({ role: "publisher" });
      expect(await lookupApp(context, "atlas", "admin")).toBeNull();
      await read(owner, { ...change, role: "admin" });
      expect(await lookupApp(context, "atlas", "admin")).toMatchObject({ role: "admin" });
      expect(await createApp(context, "No", "no")).toBeNull();
      expect((await call(guest, change)).status).toBe(403);
      expect((await call(guest, { ...change, userId: "owner", action: "revoke" })).status).toBe(
        403,
      );
      expect(
        (
          await call(guest, {
            action: "invite",
            appId: "orbit",
            role: "viewer",
            email: "another@example.com",
          })
        ).status,
      ).toBe(403);
      const invited = await read(guest, {
        action: "invite",
        appId: "atlas",
        role: "viewer",
        email: "another@example.com",
      });
      expect(invited.apps[0]!.invitations).toHaveLength(1);
      const state = await read(owner, { ...change, action: "revoke" });
      expect(state.apps[0]!.invitations).toHaveLength(0);
      expect(await lookupApp(context, "atlas")).toBeNull();
      expect(await readApps(context)).toBeNull();
      expect((await call(guest)).status).toBe(403);
    } finally {
      await dispose();
    }
  });

  it("rejects duplicate, expired and cancelled invitations", async () => {
    const { db, owner, guest, another, invite, call, read, dispose } = await setup();
    try {
      const id = await invite();
      const duplicate = {
        action: "invite",
        appId: "atlas",
        role: "viewer",
        email: "Guest@example.com",
      };
      expect((await call(owner, duplicate)).status).toBe(409);
      const cancel = { action: "cancel", invitationId: id };
      expect((await call(another, cancel)).status).toBe(403);
      await db.prepare("UPDATE managed_app_invitation SET expires_at = 1").run();
      expect((await call(guest, { action: "accept", invitationId: id })).status).toBe(403);
      const next = await invite();
      expect(next).not.toBe(id);
      expect((await call(guest, { action: "accept", invitationId: id })).status).toBe(403);
      await read(owner, { ...cancel, invitationId: next });
      expect((await call(guest, { action: "accept", invitationId: next })).status).toBe(403);
    } finally {
      await dispose();
    }
  });
});

describe("Accounts on one managed host", () => {
  const account = {
    action: "createAccount",
    name: "Separate",
    slug: "separate",
    appleTeamId: "AB12345678",
  };

  it("binds a new account to its creator without moving apps or sharing settings", async () => {
    const { owner, guest, call, read, db, dispose } = await setup();
    const scoped = (id: string, body?: Record<string, unknown>) =>
      consoleAuth.handle(requestFor(db, owner, host, "/api/auth/apps?account=" + id, body));
    try {
      expect((await call(guest, account)).status).toBe(403);
      expect((await call(owner, { ...account, slug: "other" })).status).toBe(409);
      expect((await call(owner, { ...account, appleTeamId: "invalid" })).status).toBe(400);
      expect((await scoped("b")).status).toBe(403);
      expect((await scoped("b", { action: "create", name: "Other", slug: "other" })).status).toBe(
        403,
      );
      expect((await scoped("a&account=b")).status).toBe(400);
      const created = await read(owner, account);
      expect(created).toMatchObject({
        accountId: expect.any(String),
        organization: "Separate",
        canCreateAccount: true,
        apps: [],
        canCreate: true,
        accounts: [
          { id: "a", name: "Studio", appleTeamId: null },
          { id: created.accountId, name: "Separate", appleTeamId: account.appleTeamId },
        ],
      });
      const { accountId } = created;
      expect((await call(owner, account)).status).toBe(409);
      expect(await db.prepare("SELECT count(*) AS total FROM organization").first("total")).toBe(3);
      expect(await db.prepare("SELECT count(*) AS total FROM project").first("total")).toBe(1);
      expect(
        await db
          .prepare("SELECT count(*) AS total FROM member WHERE user_id='owner'")
          .first("total"),
      ).toBe(2);
      const state = (await (
        await scoped(accountId, { action: "create", name: "Atlas 2", slug: "atlas" })
      ).json()) as AppsResponse;
      expect(state.apps).toHaveLength(1);
      expect(state.apps[0]).toMatchObject({ name: "Atlas 2", role: "admin" });
      const original = await read(owner, { action: "setAppleTeam", appleTeamId: "0123456789" });
      expect(original.apps.map((a) => a.id)).toEqual(["atlas", "orbit"]);
      expect(original.accounts.map((a) => a.appleTeamId)).toEqual([
        "0123456789",
        account.appleTeamId,
      ]);
      const cleared = (await (
        await scoped(accountId, { action: "setAppleTeam", appleTeamId: null })
      ).json()) as AppsResponse;
      expect(cleared.accounts.map((a) => a.appleTeamId)).toEqual(["0123456789", null]);
      expect(
        (
          await scoped(accountId, {
            action: "invite",
            appId: "atlas",
            role: "viewer",
            email: "another@example.com",
          })
        ).status,
      ).toBe(403);
      expect((await scoped(accountId, { action: "setAppleTeam" })).status).toBe(400);
      expect(
        (await scoped(accountId, { action: "setAppleTeam", appleTeamId: "123456789!" })).status,
      ).toBe(400);
      await db.prepare("DELETE FROM member WHERE user_id='owner' AND organization_id='a'").run();
      expect((await read(owner)).canCreateAccount).toBe(false);
      expect((await call(owner, { ...account, slug: "second" })).status).toBe(403);
    } finally {
      await dispose();
    }
  });

  it("keeps a secondary invitation and direct app admin scoped without exposing team IDs", async () => {
    const { owner, guest, call, read, db, dispose, request, invite } = await setup();
    try {
      const { accountId } = await read(owner, account);
      const scoped = (cookie: string, body?: Record<string, unknown>) =>
        consoleAuth.handle(
          requestFor(db, cookie, host, "/api/auth/apps?account=" + accountId, body),
        );
      expect((await scoped(guest)).status).toBe(403);
      const state = (await (
        await scoped(owner, { action: "create", name: "Atlas", slug: "atlas" })
      ).json()) as AppsResponse;
      const appId = state.apps[0]!.id;
      await scoped(owner, { action: "create", name: "Private", slug: "private" });
      await scoped(owner, { action: "invite", appId, role: "admin", email: "guest@example.com" });
      const pending = await read(guest);
      expect(pending.accounts).toEqual([{ id: accountId, name: "Separate" }]);
      expect(pending.apps).toHaveLength(0);
      expect(pending.pending).toHaveLength(1);
      const operation = (accountId?: string) =>
        consoleAuth.handle(
          requestFor(db, guest, host, "/api/auth/operations", {
            action: "details",
            appId,
            accountId,
          }),
        );
      expect((await operation()).status).toBe(403);
      await read(guest, { action: "accept", invitationId: pending.pending[0]!.id });
      expect((await operation()).status).toBe(200);
      expect(
        (await call(guest, { action: "setAppleTeam", appleTeamId: "0000000000" })).status,
      ).toBe(403);
      expect((await call(guest, account)).status).toBe(403);
      expect((await consoleAuth.getAccess(request(guest))).status).toBe("forbidden");
      await read(guest, { action: "accept", invitationId: await invite() });
      const primary = await read(guest);
      expect(primary.accountId).toBe("a");
      expect(primary.accounts).toEqual([
        { id: "a", name: "Studio" },
        { id: accountId, name: "Separate" },
      ]);
      expect((await operation()).status).toBe(200);
      expect((await operation("a")).status).toBe(403);
      expect((await operation("b")).status).toBe(403);
      const secondary = (await (await scoped(guest)).json()) as AppsResponse;
      expect(secondary.apps.map((a) => a.id)).toEqual([appId]);
      expect(secondary.canCreate).toBe(false);
      await scoped(owner, { action: "revoke", appId, userId: "guest" });
      expect((await operation()).status).toBe(403);
      expect((await scoped(guest)).status).toBe(403);
    } finally {
      await dispose();
    }
  });
});

it("limits directory icons and daily counts to the selected account and granted apps", async () => {
  const { db, guest, owner, call, dispose } = await setup();
  try {
    const now = Date.now();
    const day = 86400000;
    await db.batch([
      db.prepare("INSERT INTO managed_app_member VALUES ('atlas','guest','viewer',1)"),
      db.prepare(
        "INSERT INTO managed_app_icon VALUES ('orbit', 'iVBORw0KGgoAAAAAAAAAAAAAAAAAAAAAAAAAA')",
      ),
      db
        .prepare(`INSERT INTO managed_build VALUES
        ('atlas','1','ios','1.0','production','local',?,NULL),
        ('atlas','2','android','2.0','production','local',?,NULL),
        ('orbit','3','ios','3.0','production','local',?,NULL),
        ('atlas','4','android','4.0','production','local',?,NULL)`)
        .bind(now, now, now, now - 91 * day),
      db
        .prepare("INSERT INTO managed_activity VALUES ('e','atlas','submit','failed',?,NULL)")
        .bind(now),
    ]);
    const visible = (await (await call(guest)).json()) as { apps: unknown[] };
    expect(visible.apps).toHaveLength(1);
    expect(visible.apps[0]).toMatchObject({
      id: "atlas",
      summary: {
        latestVersion: "2.0",
        latestAction: "submit",
        latestState: "failed",
        daily: [
          { day: Math.floor(now / day), builds: 2, ios: 1, android: 1, operations: 1, failed: 1 },
        ],
      },
    });
    expect(JSON.stringify(visible)).not.toContain("iVBOR");
    expect(await (await call(owner)).text()).toContain("iVBOR");
  } finally {
    await dispose();
  }
});
