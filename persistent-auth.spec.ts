import { describe, expect, it } from "vitest";
import { openLocalDatabase, requestFor, testEnv, testSession } from "./auth.test-helpers";
import consoleAuth, { resolveConsoleAuthSettings } from "./console.auth";

describe("D1 authentication", () => {
  it("fails closed when the binding or mode is wrong", () => {
    expect(() => resolveConsoleAuthSettings(testEnv)).toThrow("AUTH_DB");
    expect(() =>
      resolveConsoleAuthSettings({ ...testEnv, HOT_UPDATER_CONSOLE_AUTH_MODE: "typo" }),
    ).toThrow("AUTH_MODE");
  });

  it("checks the database and verified email on every request", async () => {
    const { db, dispose } = await openLocalDatabase("0002_organizations");
    try {
      const cookie = await testSession(db, "operator");
      const access = (env = {}) => consoleAuth.getAccess(requestFor(db, cookie, env));
      expect(await access()).toMatchObject({ status: "authorized" });
      expect(
        await access({ HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS: "other.example" }),
      ).toMatchObject({ status: "forbidden" });
      expect(
        await consoleAuth.getAccess(requestFor(db, await testSession(db, "guest", false))),
      ).toMatchObject({ status: "forbidden" });

      await db.prepare("DELETE FROM session").run();
      expect(await access()).toEqual({ status: "unauthenticated" });
    } finally {
      await dispose();
    }
  });
});
