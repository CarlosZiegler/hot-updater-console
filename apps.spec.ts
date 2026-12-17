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
