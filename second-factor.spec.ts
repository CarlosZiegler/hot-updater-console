import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { expect, it } from "vitest";
import { openLocalDatabase, testEnv, testSession } from "./auth.test-helpers";
import { handleSecondFactor, needsSecondFactor } from "./auth/second-factor";

async function setup() {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0004_apps",
    "0005_operations",
    "0010_second_factor",
    "0011_mcp",
    "0012_mcp_scopes",
  );
  await testSession(db, "user");
  const ctx = {
    db,
    userId: "user",
    sessionId: "user",
    origin: testEnv.BETTER_AUTH_URL,
    email: "user@example.com",
    secret: testEnv.BETTER_AUTH_SECRET,
  };
  const addSession = (id: string) =>
    db
      .prepare(
        "INSERT INTO session(id,user_id,token,expires_at,created_at,updated_at) VALUES (?,'user',?,?,?,?)",
      )
      .bind(id, id, Date.now() + 100000, Date.now(), Date.now())
      .run();
  const run = (action: string, code?: string, sessionId = "user", origin = ctx.origin) =>
    handleSecondFactor(
      new Request(ctx.origin + "/api/auth/second-factor", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ action, code }),
      }),
      { ...ctx, sessionId },
    );
  async function begin() {
    const response = await run("begin");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { uri, codes } = (await response.json()) as { uri: string; codes: string[] };
    const seed = new TextDecoder().decode(base32.decode(new URL(uri).searchParams.get("secret")!));
    return { seed, codes, otp: createOTP(seed) };
  }
  return { db, dispose, addSession, run, begin };
}

it("enrolls only after proof and revokes older sessions, CLI and MCP grants", async () => {
  const { db, dispose, addSession, run, begin } = await setup();
  try {
    await addSession("older");
    await db.batch([
      db.prepare(
        "INSERT INTO organization (id,name,slug,created_at) VALUES ('org','Demo','demo',1)",
      ),
      db.prepare("INSERT INTO managed_app VALUES ('demo','org','Demo','demo',1)"),
      db.prepare("INSERT INTO managed_cli VALUES ('auth','user',100)"),
      db.prepare(
        "INSERT INTO managed_mcp_directory(id,user_id,scope,origin,challenge,created_at,expires_at) VALUES ('global','user','global','test','challenge2',1,100)",
      ),
      db.prepare(
        "INSERT INTO managed_mcp(id,user_id,app_id,organization_id,origin,challenge,created_at,expires_at) VALUES ('id','user','demo','org','test','challenge',1,100)",
      ),
    ]);
    const { seed, codes, otp } = await begin();
    expect(await needsSecondFactor(db, "user", "older")).toBe(false);
    const stored = JSON.stringify(await db.prepare("SELECT * FROM console_second_factor").first());
    expect(stored).not.toContain(seed);
    expect(stored).not.toContain(codes[0].replaceAll("-", ""));
    const first = await otp.hotp(Math.floor(Date.now() / 30000) - 1);
    expect((await run("activate", first, "older")).status).toBe(409);
    expect((await run("activate", codes[0])).status).toBe(400);
    expect((await run("activate", await otp.totp())).status).toBe(200);
    expect(await needsSecondFactor(db, "user", "user")).toBe(false);
    expect(await db.prepare("SELECT * FROM session WHERE id='older'").first()).toBeNull();
    expect(await db.prepare("SELECT * FROM managed_cli").first()).toBeNull();
    expect(await db.prepare("SELECT * FROM managed_mcp_connection").first()).toBeNull();
    await addSession("new");
    expect(await needsSecondFactor(db, "user", "new")).toBe(true);
    for (const action of ["begin", "status", "regenerate", "disable"])
      expect((await run(action, codes[0], "new")).status).toBe(403);
    expect((await run("challenge", first, "new")).status).toBe(400);
    expect(
      (await run("challenge", await otp.hotp(Math.floor(Date.now() / 30000) + 1), "new")).status,
    ).toBe(200);
    expect(await needsSecondFactor(db, "user", "new")).toBe(false);
  } finally {
    await dispose();
  }
});

it("consumes recovery codes once and rechecks the factor before replacing or disabling it", async () => {
  const { db, dispose, addSession, run, begin } = await setup();
  try {
    const { codes, otp } = await begin();
    expect((await run("activate", await otp.totp())).status).toBe(200);
    await addSession("fresh");
    await addSession("other");
    const attempts = await Promise.all(
      ["fresh", "other"].map((id) => run("challenge", codes[0], id)),
    );
    expect(attempts.filter((x) => x.ok)).toHaveLength(1);
    const rejected = attempts[0].ok ? "other" : "fresh";
    expect(await needsSecondFactor(db, "user", rejected)).toBe(true);
    expect((await run("challenge", codes[0], rejected)).status).toBe(400);
    expect((await run("disable")).status).toBe(400);
    const regenerated = await run("regenerate", codes[1]);
    expect(regenerated.status).toBe(200);
    const replacement = (await regenerated.json()) as { codes: string[] };
    expect((await run("challenge", codes[2], rejected)).status).toBe(400);
    expect((await run("challenge", replacement.codes[0], rejected)).status).toBe(200);
    expect((await run("disable", undefined, rejected)).status).toBe(200);
    expect(await db.prepare("SELECT * FROM console_second_factor").first()).toBeNull();
    expect(await db.prepare("SELECT * FROM console_second_factor_session").first()).toBeNull();
  } finally {
    await dispose();
  }
});

it("limits attempts across sessions and blocks expired setup, stale sessions and other origins", async () => {
  const { db, dispose, addSession, run, begin } = await setup();
  try {
    expect((await run("begin", undefined, "user", "https://other.invalid")).status).toBe(403);
    await db.prepare("UPDATE session SET created_at=1").run();
    expect((await run("begin")).status).toBe(401);
    await db.prepare("UPDATE session SET created_at=?").bind(Date.now()).run();
    const stale = await begin();
    await db.prepare("UPDATE console_second_factor SET setup_until=1").run();
    expect((await run("activate", await stale.otp.totp())).status).toBe(409);
    const { codes, otp } = await begin();
    expect((await run("activate", await otp.totp())).status).toBe(200);
    await addSession("new");
    for (let i = 0; i < 5; i++) expect((await run("challenge", "wrong", "new")).status).toBe(400);
    await addSession("other");
    expect((await run("challenge", codes[0], "other")).status).toBe(429);
    await db.prepare("UPDATE console_second_factor SET window_start=1").run();
    expect((await run("challenge", codes[0], "other")).status).toBe(200);
  } finally {
    await dispose();
  }
});
