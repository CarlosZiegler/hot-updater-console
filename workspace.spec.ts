import { describe, expect, it } from "vitest";
import { openLocalDatabase, requestFor, testEnv, testSession } from "./auth.test-helpers";
import consoleAuth, { resolveConsoleAuthSettings } from "./console.auth";

const host = {
  HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
  HOT_UPDATER_CONSOLE_PROJECT_ID: "atlas",
};

describe("Organization access", () => {
  it("does not fall back to the email allowlist on configuration errors", () => {
    expect(() => resolveConsoleAuthSettings({ ...testEnv, ...host })).toThrow("AUTH_DB");
  });

  it("isolates origin, organization and project and rechecks grants", async () => {
    const { db, dispose } = await openLocalDatabase("0002_organizations");
    try {
      const owner = await testSession(db, "owner");
      const operator = await testSession(db, "operator");
      const outsider = await testSession(db, "outsider");
      const access = (cookie: string, override = {}) =>
        consoleAuth.getAccess(requestFor(db, cookie, { ...host, ...override }));
      await db.batch([
        db.prepare(`INSERT INTO organization (id, name, slug, created_at)
          VALUES ('a','Atlas','atlas',1), ('b','Beta','beta',1)`),
        db.prepare(`INSERT INTO project (id, organization_id, name, url)
          VALUES ('atlas','a','Atlas','https://console.example.com'),
                 ('orbit','a','Orbit','https://orbit.example.com'),
                 ('unsafe','a','Unsafe','http://unsafe.example.com'),
                 ('other','b','Other','https://other.example.com')`),
        db.prepare(`INSERT INTO member (id, organization_id, user_id, role, created_at)
          VALUES ('one','a','owner','owner',1), ('two','a','operator','member',1),
                 ('three','b','outsider','admin',1)`),
      ]);
      expect(await access(owner)).toMatchObject({
        status: "authorized",
        principal: {
          workspace: {
            currentProjectId: "atlas",
            canManageMembers: true,
            projects: [
              { id: "atlas", organizationName: "Atlas", organizationId: "a" },
              { id: "orbit" },
            ],
          },
        },
      });
      expect(await access(owner, { HOT_UPDATER_CONSOLE_PROJECT_ID: "orbit" })).toMatchObject({
        status: "forbidden",
      });
      expect(await access(owner, { BETTER_AUTH_URL: "https://other.example.com" })).toMatchObject({
        status: "forbidden",
      });
      expect(await access(outsider)).toMatchObject({
        status: "forbidden",
        principal: { requiresProjectAccess: true },
      });
      expect(await access(operator)).toMatchObject({ status: "forbidden" });
      await expect(
        db.prepare("INSERT INTO project_member VALUES ('a', 'atlas', 'three')").run(),
      ).rejects.toThrow();
      await db.prepare("INSERT INTO project_member VALUES ('a', 'atlas', 'two')").run();
      expect(await access(operator)).toMatchObject({
        status: "authorized",
        principal: { workspace: { canManageMembers: false, projects: [{ id: "atlas" }] } },
      });
      await db.prepare("DELETE FROM project_member").run();
      expect(await access(operator)).toMatchObject({ status: "forbidden" });
      await db.prepare("UPDATE member SET role = 'viewer' WHERE id = 'one'").run();
      expect(await access(owner)).toMatchObject({ status: "forbidden" });
      expect(() =>
        resolveConsoleAuthSettings({
          ...testEnv,
          AUTH_DB: db,
          HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
        }),
      ).toThrow("PROJECT_ID");
      expect(() =>
        resolveConsoleAuthSettings({
          ...testEnv,
          AUTH_DB: db,
          HOT_UPDATER_CONSOLE_PROJECT_ID: "atlas",
        }),
      ).toThrow("organization access");
    } finally {
      await dispose();
    }
  });
});

describe("Provisioned password sign-in", () => {
  it("only accepts explicit organization configuration and keeps registration closed", async () => {
    const { db, dispose } = await openLocalDatabase("0002_organizations", "0003_rate_limit");
    try {
      const mode = {
        HOT_UPDATER_CONSOLE_SIGN_IN: "password",
        GOOGLE_CLIENT_ID: undefined,
        GOOGLE_CLIENT_SECRET: undefined,
      };
      expect(() => resolveConsoleAuthSettings({ ...testEnv, ...mode, AUTH_DB: db })).toThrow("organization");
      expect(() => resolveConsoleAuthSettings({
        ...testEnv, ...host, AUTH_DB: db, HOT_UPDATER_CONSOLE_SIGN_IN: "password",
      })).toThrow("without OAuth");
      const post = (path: string, env = { ...host, ...mode }) =>
        requestFor(db, "", env, path, { email: "operator@example.com", password: "example-only" });
      const login = "/api/auth/sign-in/email";
      expect(consoleAuth.isPasswordEnabled(post(login))).toBe(true);
      expect((await consoleAuth.handle(post("/api/auth/sign-up/email"))).status).toBe(404);
      expect((await consoleAuth.handle(requestFor(db, "", host, login, {}))).status).toBe(404);
      const wrongOrigin = post(login);
      wrongOrigin.headers.set("origin", "https://other.example.com");
      expect((await consoleAuth.handle(wrongOrigin)).status).toBe(403);
      const unknown = post(login);
      unknown.headers.set("x-forwarded-for", "192.0.2.1");
      expect((await consoleAuth.handle(unknown)).status).toBe(401);
      const row = await db.prepare("SELECT count FROM rate_limit").first<{ count: number }>();
      expect(row?.count).toBe(1);
    } finally {
      await dispose();
    }
  });
});
