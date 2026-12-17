import { describe, expect, it } from "vitest";
import { openLocalDatabase, requestFor, testSession } from "./auth.test-helpers";
import consoleAuth from "./console.auth";

const host = {
  HOT_UPDATER_CONSOLE_AUTH_MODE: "organization",
  HOT_UPDATER_CONSOLE_PROJECT_ID: "atlas",
};
const otherHost = {
  ...host,
  HOT_UPDATER_CONSOLE_PROJECT_ID: "orbit",
  BETTER_AUTH_URL: "https://orbit.example.com",
};

const readInvitation = async (response: Response) => {
  const invite: unknown = await response.json();
  if (!invite || typeof invite !== "object" || !("id" in invite) || typeof invite.id !== "string") {
    throw new Error("Missing invitation ID");
  }
  return invite;
};

const setup = async () => {
  const { db, dispose } = await openLocalDatabase("0002_organizations");
  try {
    const owner = await testSession(db, "owner");
    const operator = await testSession(db, "operator");
    const visitor = await testSession(db, "visitor", false);
    await db.batch([
      db.prepare(`INSERT INTO organization (id, name, slug, created_at)
        VALUES ('a','Atlas','atlas',1)`),
      db.prepare(`INSERT INTO project (id, organization_id, name, url)
        VALUES ('atlas','a','Atlas','https://console.example.com'),
               ('orbit','a','Orbit','https://orbit.example.com')`),
      db.prepare(`INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES ('one','a','owner','owner',1)`),
    ]);
    const call = (cookie: string, operation: string, body?: Record<string, unknown>, env = host) =>
      consoleAuth.handle(requestFor(db, cookie, env, `/api/auth/organization/${operation}`, body));
    const invite = (extra = {}) =>
      call(owner, "invite-member", {
        organizationId: "a",
        email: "operator@example.com",
        role: "member",
        ...extra,
      });
    const access = (cookie: string, env = host) =>
      consoleAuth.getAccess(requestFor(db, cookie, env));
    return { db, call, invite, access, owner, operator, visitor, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
};

describe("Organization API with a local D1 database", () => {
  it("binds invitations to the server's project and removes access immediately", async () => {
    const { call, invite, access, owner, operator, dispose } = await setup();
    try {
      expect(await access(operator)).toMatchObject({ status: "forbidden" });
      const response = await invite({ projectId: "orbit" });
      expect(response.status).toBe(200);
      const invitation = await readInvitation(response);
      expect(invitation).toMatchObject({ status: "pending", projectId: "atlas" });
      const invitations = await call(owner, "list-invitations?organizationId=a");
      expect(await invitations.json()).toMatchObject([
        {
          projectId: "atlas",
          id: invitation.id,
          email: "operator@example.com",
          expiresAt: expect.any(String),
        },
      ]);
      const body = { invitationId: invitation.id };
      expect((await call(owner, "accept-invitation", body)).ok).toBe(false);
      expect((await call(operator, "accept-invitation", body, otherHost)).ok).toBe(false);
      expect((await call(operator, "accept-invitation", body)).status).toBe(200);
      expect(await access(operator)).toMatchObject({
        status: "authorized",
        principal: {
          workspace: { projects: [{ id: "atlas" }], canManageMembers: false },
        },
      });
      expect(await access(operator, otherHost)).toMatchObject({ status: "forbidden" });
      const members = await call(owner, "list-members?organizationId=a");
      expect(await members.json()).toMatchObject({
        total: 2,
        members: expect.arrayContaining([
          expect.objectContaining({
            role: "member",
            user: expect.objectContaining({ email: "operator@example.com" }),
          }),
        ]),
      });
      expect((await call(operator, "list-members?organizationId=a")).status).toBe(403);
      expect(
        (
          await call(operator, "invite-member", {
            organizationId: "a",
            email: "guest@example.com",
            role: "member",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(owner, "remove-member", {
            organizationId: "a",
            memberIdOrEmail: "operator@example.com",
          })
        ).status,
      ).toBe(200);
      expect(await access(operator)).toMatchObject({ status: "forbidden" });
      expect((await call(operator, "accept-invitation", body)).ok).toBe(false);
    } finally {
      await dispose();
    }
  });

  it("checks the origin and live allowlist before handling management requests", async () => {
    const { db, owner, dispose } = await setup();
    try {
      const invite = requestFor(db, owner, host, "/api/auth/organization/invite-member", {
        organizationId: "a",
        email: "operator@example.com",
        role: "member",
      });
      invite.headers.set("origin", "https://orbit.example.com");
      expect((await consoleAuth.handle(invite)).status).toBe(403);
      const list = requestFor(
        db,
        owner,
        {
          ...host,
          HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS: "other.example",
        },
        "/api/auth/organization/list-members?organizationId=a",
      );
      expect((await consoleAuth.handle(list)).status).toBe(403);
    } finally {
      await dispose();
    }
  });

  it("prevents role escalation, cross-project cancellation and unverified acceptance", async () => {
    const { call, invite, owner, visitor, dispose } = await setup();
    try {
      expect((await invite({ role: "admin" })).status).toBe(403);
      expect((await invite({ email: "other@outside.test" })).status).toBe(403);
      expect((await invite({ organizationId: "another" })).status).toBe(403);
      expect(
        (await call(owner, "list-members?organizationId=a&organizationSlug=another")).status,
      ).toBe(403);
      expect((await call(owner, "update-member-role", { organizationId: "a" })).status).toBe(403);
      const invitation = await readInvitation(await invite({ email: "visitor@example.com" }));
      const body = { invitationId: invitation.id };
      expect((await call(visitor, "accept-invitation", body)).status).toBe(403);
      expect((await call(owner, "cancel-invitation", body, otherHost)).ok).toBe(false);
      expect((await call(owner, "cancel-invitation", body)).status).toBe(200);
    } finally {
      await dispose();
    }
  });
});
