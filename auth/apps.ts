import { readDirectory } from "./directory";
import type { D1Database } from "@cloudflare/workers-types";

const roles = ["viewer", "developer", "publisher", "admin"] as const;
export type AppRole = (typeof roles)[number];
type Account = { id: string; name: string; appleTeamId?: string | null };
type AccountAccess = Account & { canCreate: boolean; hasApps: boolean };
export type AppContext = Readonly<{
  baseURL: string;
  accounts: AccountAccess[];
  canCreateAccount: boolean;
  db: D1Database;
  organizationId: string;
  organization: string;
  canCreate: boolean;
  userId: string;
  email: string;
}>;

type App = { id: string; name: string; slug: string; role: AppRole };
type Member = { userId: string; name: string; email: string; role: AppRole; inherited: boolean };
type Invitation = { id: string; email: string; role: AppRole; expiresAt: string };
type Pending = Omit<Invitation, "email"> & { appId: string; name: string };
export type AppsResponse = {
  accountId: string;
  accounts: Account[];
  canCreateAccount: boolean;
  organization: string;
  canCreate: boolean;
  userId: string;
  apps: (App & { members: Member[]; invitations: Invitation[] })[];
  pending: Pending[];
};

const isRole = (value: unknown): value is AppRole => roles.some((role) => role === value);

const authorizedInviter = `
  EXISTS (SELECT 1 FROM managed_app_access sender
    WHERE sender.app_id = i.app_id AND sender.user_id = i.inviter_id AND sender.role = 'admin')
`;

// A managed account belongs to this shared host only. Membership of an
// unrelated Better Auth organization never makes its apps visible here.
export const getAppContext = async (
  db: D1Database,
  baseURL: string,
  userId: string,
): Promise<AppContext | null> => {
  const { results } = await db
    .prepare(`
    WITH access AS (
      SELECT o.id, o.name, u.email, s.organization_id = s.host_organization_id AS isHost,
        coalesce(m.role IN ('owner','admin'), 0) AS canCreate,
        CASE WHEN m.role IN ('owner','admin') THEN s.apple_team_id END AS appleTeamId,
        EXISTS (
          SELECT 1 FROM managed_app a JOIN managed_app_access g ON g.app_id = a.id
          WHERE a.organization_id = o.id AND g.user_id = u.id
        ) AS hasApps,
        EXISTS (
          SELECT 1 FROM managed_app_invitation i JOIN managed_app a ON a.id = i.app_id
          WHERE a.organization_id = o.id AND i.email = u.email AND i.expires_at > ?
          AND ${authorizedInviter}
        ) AS pending
      FROM managed_account_scope s JOIN organization o ON o.id = s.organization_id
      JOIN user u ON u.id = ? AND u.email_verified = 1
      LEFT JOIN member m ON m.organization_id = o.id AND m.user_id = u.id
      WHERE s.url = ?
    )
    SELECT * FROM access WHERE canCreate OR hasApps OR pending
    ORDER BY isHost DESC, (canCreate OR hasApps) DESC, name, id
  `)
    .bind(Date.now(), userId, baseURL)
    .all<{
      id: string;
      name: string;
      email: string;
      isHost: number;
      canCreate: number;
      hasApps: number;
      appleTeamId: string | null;
    }>();
  const first = results[0];
  if (!first) return null;
  const accounts = results.map(({ id, name, appleTeamId, canCreate, hasApps }) => ({
    id,
    name,
    canCreate: Boolean(canCreate),
    hasApps: Boolean(hasApps),
    ...(canCreate ? { appleTeamId } : {}),
  }));
  return {
    db,
    baseURL,
    userId,
    accounts,
    canCreateAccount: Boolean(first.isHost && first.canCreate),
    email: first.email.trim().toLowerCase(),
    organizationId: first.id,
    organization: first.name,
    canCreate: Boolean(first.canCreate),
  };
};

export const selectAccount = (context: AppContext, accountId: string): AppContext | null => {
  const account = context.accounts.find(({ id }) => id === accountId);
  return account
    ? {
        ...context,
        organizationId: account.id,
        organization: account.name,
        canCreate: account.canCreate,
      }
    : null;
};

const visibleApps = `
  SELECT a.id, a.name, a.slug, mine.role
  FROM managed_app a JOIN managed_app_access mine ON mine.app_id = a.id
  WHERE mine.user_id = ? AND a.organization_id = ?
`;

// Recheck the grant on every operation, including calls made by CLI clients.
export const lookupApp = async (
  context: AppContext,
  appId: string,
  minimum: AppRole = "viewer",
): Promise<App | null> => {
  const app = await context.db
    .prepare(`${visibleApps} AND a.id = ?`)
    .bind(context.userId, context.organizationId, appId)
    .first<App>();
  return app && isRole(minimum) && roles.indexOf(app.role) >= roles.indexOf(minimum) ? app : null;
};

const validApp = (name: string, slug: string) =>
  name.length > 0 &&
  name.length <= 80 &&
  !/[\x00-\x1f\x7f]/u.test(name) &&
  slug.length <= 48 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug);

export const createApp = async (
  context: AppContext,
  name: string,
  slug: string,
): Promise<App | null> => {
  const { db, organizationId, userId } = context;
  const title = name.trim();
  if (!context.canCreate || !validApp(title, slug)) return null;
  const id = crypto.randomUUID();
  const result = await db
    .prepare(`
    INSERT INTO managed_app (id, organization_id, name, slug, created_at)
    SELECT ?, organization_id, ?, ?, ? FROM member
    WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin')
    ON CONFLICT (organization_id, slug) DO NOTHING
  `)
    .bind(id, title, slug, Date.now(), organizationId, userId)
    .run();
  return result.meta.changes ? { id, name: title, slug, role: "admin" } : null;
};

export const readApps = async (context: AppContext): Promise<AppsResponse | null> => {
  const { db, organizationId, userId, email } = context;
  const now = Date.now();
  const [visible, pending] = await db.batch([
    db.prepare(`${visibleApps} ORDER BY a.name, a.id`).bind(userId, organizationId),
    db
      .prepare(`
      SELECT i.id, i.app_id AS appId, a.name, i.role, i.expires_at AS expiresAt
      FROM managed_app_invitation i JOIN managed_app a ON a.id = i.app_id
      WHERE i.email = ? AND a.organization_id = ? AND i.expires_at > ?
        AND ${authorizedInviter}
      ORDER BY i.created_at DESC
    `)
      .bind(email, organizationId, now),
  ]);
  if (!context.canCreate && !visible.results.length && !pending.results.length) return null;

  const apps = new Map<string, AppsResponse["apps"][number]>();
  for (const app of visible.results as App[]) {
    apps.set(app.id, { ...app, members: [], invitations: [] });
  }
  if ([...apps.values()].some((app) => app.role === "admin")) {
    const [members, invitations] = await db.batch([
      db
        .prepare(`
        SELECT access.app_id AS appId, u.id AS userId, u.name, u.email, access.role, access.inherited
        FROM managed_app_access access JOIN user u ON u.id = access.user_id
        WHERE access.app_id IN (SELECT id FROM (${visibleApps}) WHERE role = 'admin')
        ORDER BY access.inherited DESC, u.name, u.id
      `)
        .bind(userId, organizationId),
      db
        .prepare(`
        SELECT i.id, i.app_id AS appId, i.email, i.role, i.expires_at AS expiresAt
        FROM managed_app_invitation i
        WHERE i.app_id IN (SELECT id FROM (${visibleApps}) WHERE role = 'admin')
          AND i.expires_at > ? ORDER BY i.created_at DESC
      `)
        .bind(userId, organizationId, now),
    ]);
    for (const row of members.results) {
      const { appId, inherited, ...member } = row as Omit<Member, "inherited"> & {
        appId: string;
        inherited: number;
      };
      apps.get(appId)?.members.push({ ...member, inherited: Boolean(inherited) });
    }
    for (const row of invitations.results) {
      const { appId, expiresAt, ...invitation } = row as Omit<Invitation, "expiresAt"> & {
        appId: string;
        expiresAt: number;
      };
      apps
        .get(appId)
        ?.invitations.push({ ...invitation, expiresAt: new Date(expiresAt).toISOString() });
    }
  }
  return {
    accountId: organizationId,
    accounts: context.accounts.map(({ id, name, canCreate, appleTeamId }) =>
      canCreate ? { id, name, appleTeamId } : { id, name },
    ),
    canCreateAccount: context.canCreateAccount,
    organization: context.organization,
    canCreate: context.canCreate,
    userId,
    apps: [...apps.values()],
    pending: pending.results.map((row) => {
      const { expiresAt, ...invitation } = row as Omit<Pending, "expiresAt"> & {
        expiresAt: number;
      };
      return { ...invitation, expiresAt: new Date(expiresAt).toISOString() };
    }),
  };
};

const adminApps = `SELECT id FROM (${visibleApps}) WHERE role = 'admin'`;

const acceptInvitation = async (context: AppContext, invitationId: string) => {
  const { db, organizationId, userId, email } = context;
  const now = Date.now();
  // D1 batches are atomic. Concurrent accept/revoke attempts cannot consume
  // a different invitation, restore a revoked grant or overwrite a role.
  const [grant] = await db.batch([
    db
      .prepare(`
      INSERT INTO managed_app_member (app_id, user_id, role, created_at)
      SELECT i.app_id, u.id, i.role, ?
      FROM managed_app_invitation i JOIN managed_app a ON a.id = i.app_id
      JOIN user u ON u.id = ? AND u.email_verified = 1 AND i.email = u.email
      WHERE i.id = ? AND i.email = ? AND i.expires_at > ?
        AND a.organization_id = ? AND ${authorizedInviter}
        AND NOT EXISTS (SELECT 1 FROM managed_app_access existing
          WHERE existing.app_id = i.app_id AND existing.user_id = u.id)
    `)
      .bind(now, userId, invitationId, email, now, organizationId),
    db
      .prepare(`
      DELETE FROM managed_app_invitation WHERE id = ? AND email = ?
        AND app_id IN (SELECT id FROM (${visibleApps}))
    `)
      .bind(invitationId, email, userId, organizationId),
  ]);
  return grant.meta.changes > 0;
};

const invite = async (context: AppContext, appId: string, address: string, role: AppRole) => {
  const { db, userId, organizationId } = context;
  const now = Date.now();
  const result = await db
    .prepare(`
    INSERT INTO managed_app_invitation (id, app_id, email, role, inviter_id, expires_at, created_at)
    SELECT ?, a.id, ?, ?, ?, ?, ? FROM managed_app a
    WHERE a.id = ? AND a.id IN (${adminApps})
      AND NOT EXISTS (
        SELECT 1 FROM managed_app_access g JOIN user u ON u.id = g.user_id
        WHERE g.app_id = a.id AND u.email = ? COLLATE NOCASE
      )
    ON CONFLICT (app_id, email) DO UPDATE SET
      id = excluded.id, role = excluded.role, inviter_id = excluded.inviter_id,
      expires_at = excluded.expires_at, created_at = excluded.created_at
    WHERE managed_app_invitation.expires_at <= excluded.created_at
  `)
    .bind(
      crypto.randomUUID(),
      address,
      role,
      userId,
      now + 7 * 86400000,
      now,
      appId,
      userId,
      organizationId,
      address,
    )
    .run();
  return result.meta.changes > 0;
};

const updateMember = async (context: AppContext, appId: string, target: string, role?: AppRole) => {
  const { db, userId, organizationId } = context;
  const change = role ? "UPDATE managed_app_member SET role = ?" : "DELETE FROM managed_app_member";
  const memberChange = db
    .prepare(`
    ${change}
    WHERE app_id = ? AND user_id = ? AND app_id IN (${adminApps})
      AND NOT EXISTS (SELECT 1 FROM managed_app_access inherited
        WHERE inherited.app_id = managed_app_member.app_id
          AND inherited.user_id = managed_app_member.user_id AND inherited.inherited = 1)
  `)
    .bind(...(role ? [role] : []), appId, target, userId, organizationId);
  const [result] = await db.batch([
    memberChange,
    db
      .prepare(`
      DELETE FROM managed_app_invitation WHERE app_id = ? AND inviter_id = ?
        AND app_id IN (${adminApps})
        AND NOT EXISTS (SELECT 1 FROM managed_app_access sender
          WHERE sender.app_id = managed_app_invitation.app_id
          AND sender.user_id = managed_app_invitation.inviter_id AND sender.role = 'admin')
    `)
      .bind(appId, target, userId, organizationId),
  ]);
  return result.meta.changes > 0;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const changeApps = async (context: AppContext, body: unknown) => {
  if (!isObject(body)) return 400;
  const { action, appId, role, invitationId } = body;
  if (action === "create") {
    if (!context.canCreate) return 403;
    if (
      typeof body.name !== "string" ||
      typeof body.slug !== "string" ||
      !validApp(body.name.trim(), body.slug)
    )
      return 400;
    return (await createApp(context, body.name, body.slug)) ? 200 : 409;
  }
  if (action === "accept" || action === "cancel") {
    if (typeof invitationId !== "string" || !invitationId) return 400;
    if (action === "accept") return (await acceptInvitation(context, invitationId)) ? 200 : 403;
    const result = await context.db
      .prepare(`
      DELETE FROM managed_app_invitation WHERE id = ? AND app_id IN (${adminApps})
    `)
      .bind(invitationId, context.userId, context.organizationId)
      .run();
    return result.meta.changes ? 200 : 403;
  }
  if (typeof appId !== "string" || !appId) return 400;
  if (!(await lookupApp(context, appId, "admin"))) return 403;
  if (action === "invite") {
    if (!isRole(role) || typeof body.email !== "string") return 400;
    const email = body.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email)) return 400;
    return (await invite(context, appId, email, role)) ? 200 : 409;
  }
  if (action !== "role" && action !== "revoke") return 400;
  if (typeof body.userId !== "string" || body.userId === context.userId) return 403;
  if (action === "role" && !isRole(role)) return 400;
  const next = action === "role" && isRole(role) ? role : undefined;
  return (await updateMember(context, appId, body.userId, next)) ? 200 : 403;
};

const errors = {
  400: "Invalid application request.",
  401: "Sign in to continue.",
  403: "Access denied.",
  404: "Applications are not enabled.",
  405: "Unsupported method.",
  409: "The application or invitation already exists.",
  503: "Applications are temporarily unavailable.",
};

const noStore = { "cache-control": "private, no-store" };

export const appError = (status: keyof typeof errors) =>
  Response.json({ error: errors[status] }, { status, headers: noStore });

const changeAccount = async (context: AppContext, body: Record<string, unknown>) => {
  const { db, baseURL, userId, organizationId } = context;
  const creating = body.action === "createAccount";
  if (creating ? !context.canCreateAccount : !context.canCreate) return appError(403);
  const team = creating ? (body.appleTeamId ?? null) : body.appleTeamId;
  if (team !== null && (typeof team !== "string" || !/^[A-Z0-9]{10}$/.test(team)))
    return appError(400);

  let id = organizationId;
  if (creating) {
    if (
      typeof body.name !== "string" ||
      typeof body.slug !== "string" ||
      !validApp(body.name.trim(), body.slug)
    )
      return appError(400);
    id = crypto.randomUUID();
    const now = Date.now();
    // Only the primary host's administrators may create accounts. A slug
    // collision inserts no rows and never grants access to the existing owner.
    const [created] = await db.batch([
      db
        .prepare(`
        INSERT INTO organization (id, name, slug, created_at)
        SELECT ?, ?, ?, ? FROM project p JOIN member m ON m.organization_id = p.organization_id
        WHERE p.id = 'shared' AND p.url = ? AND m.user_id = ? AND m.role IN ('owner','admin')
        ON CONFLICT (slug) DO NOTHING
      `)
        .bind(id, body.name.trim(), body.slug, now, baseURL, userId),
      db
        .prepare(`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        SELECT ?, id, ?, 'owner', ? FROM organization WHERE id = ?
      `)
        .bind(crypto.randomUUID(), userId, now, id),
      db
        .prepare(`
        INSERT INTO managed_account (organization_id, host_organization_id, host_project_id, apple_team_id)
        SELECT o.id, p.organization_id, p.id, ? FROM organization o JOIN project p ON p.id = 'shared'
        WHERE o.id = ? AND p.url = ?
      `)
        .bind(team, id, baseURL),
    ]);
    if (!created.meta.changes) return appError(409);
  } else {
    const updated = await db
      .prepare(`
      INSERT INTO managed_account (organization_id, host_organization_id, host_project_id, apple_team_id)
      SELECT s.organization_id, s.host_organization_id, s.host_id, ?
      FROM managed_account_scope s JOIN member m ON m.organization_id = s.organization_id
      WHERE s.organization_id = ? AND s.url = ? AND m.user_id = ? AND m.role IN ('owner','admin')
      ON CONFLICT (organization_id) DO UPDATE SET apple_team_id = excluded.apple_team_id
    `)
      .bind(team, organizationId, baseURL, userId)
      .run();
    if (!updated.meta.changes) return appError(403);
  }
  const updated = await getAppContext(db, baseURL, userId);
  return (updated && selectAccount(updated, id)) ?? appError(403);
};

export const handleApps = async (request: Request, initial: AppContext) => {
  const ids = new URL(request.url).searchParams.getAll("account");
  if (ids.length > 1) return appError(400);
  let context = ids.length ? selectAccount(initial, ids[0]!) : initial;
  if (!context) return appError(403);
  if (request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (isObject(body) && (body.action === "createAccount" || body.action === "setAppleTeam")) {
      const updated = await changeAccount(context, body);
      if (updated instanceof Response) return updated;
      context = updated;
    } else {
      const status = await changeApps(context, body);
      if (status !== 200) return appError(status);
    }
  } else if (request.method !== "GET") {
    return appError(405);
  }
  const state = await readApps(context);
  if (!state) return appError(403);
  const { today, summaries } = await readDirectory(context);
  const apps = state.apps.map((app) => ({ ...app, summary: summaries.get(app.id) }));
  return Response.json({ ...state, today, apps }, { headers: noStore });
};
