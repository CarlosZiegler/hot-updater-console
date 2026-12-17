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
