import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { openLocalDatabase, requestFor, testSession } from "./auth.test-helpers";
import consoleAuth from "./console.auth";

it("enrolls only the designated verified GitHub identity, once", async () => {
  const { db, dispose } = await openLocalDatabase("0002_organizations", "0003_rate_limit");
  try {
    const sql = await readFile("auth/github-owner.sql", "utf8");
    const trigger = sql.indexOf("CREATE TRIGGER");
    await db.prepare(sql.slice(0, trigger)).run();
    await db.prepare(sql.slice(trigger)).run();
    await db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('a','Demo','demo',1)").run();
    await db.prepare("INSERT INTO project VALUES ('demo','a','Demo','https://console.example.com')").run();
    await db.prepare("INSERT INTO pending_github_owner VALUES ('a','42','owner@example.com')").run();
    const settings = { HOT_UPDATER_CONSOLE_AUTH_MODE: "organization", HOT_UPDATER_CONSOLE_PROJECT_ID: "demo",
      GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined, GITHUB_CLIENT_ID: "demo", GITHUB_CLIENT_SECRET: "example" };
    const owner = await testSession(db, "owner", false);
    const other = await testSession(db, "other");
    const login = async (provider: string, id: string, user: string) => {
      await db.prepare("DELETE FROM account").run();
      await db.prepare("INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES ('one', ?, ?, ?, 1, 1)").bind(id, provider, user).run();
      return consoleAuth.getAccess(requestFor(db, user === "owner" ? owner : other, settings));
    };
    expect((await login("github", "42", "owner")).status).toBe("forbidden");
    await db.prepare("UPDATE user SET email_verified = 1 WHERE id = 'owner'").run();
    expect((await login("google", "42", "owner")).status).toBe("forbidden");
    expect((await login("github", "99", "owner")).status).toBe("forbidden");
    expect((await login("github", "42", "other")).status).toBe("forbidden");
    expect(await login("github", "42", "owner")).toMatchObject({
      status: "authorized", principal: { workspace: { canManageMembers: true } },
    });
    expect(await db.prepare("SELECT * FROM pending_github_owner").first()).toBeNull();
    await db.prepare("DELETE FROM member").run();
    expect((await login("github", "42", "owner")).status).toBe("forbidden");
  } finally {
    await dispose();
  }
});
