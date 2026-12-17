import type { D1Database } from "@cloudflare/workers-types";

const roles = ["viewer", "developer", "publisher", "admin"] as const;
export type AppRole = (typeof roles)[number];
export type AppContext = Readonly<{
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
  organization: string;
  canCreate: boolean;
  userId: string;
  apps: (App & { members: Member[]; invitations: Invitation[] })[];
  pending: Pending[];
};

const isRole = (value: unknown): value is AppRole => roles.some((role) => role === value);

// The shared project only identifies the host. A managed app never grants
// membership in the organization or a project in the legacy console.
export const getAppContext = async (
  db: D1Database,
  baseURL: string,
  userId: string,
): Promise<AppContext | null> => {
  const identity = await db
    .prepare(`
    SELECT o.id AS organizationId, o.name AS organization, u.email, m.role
    FROM project p JOIN organization o ON o.id = p.organization_id
    JOIN user u ON u.id = ? AND u.email_verified = 1
    LEFT JOIN member m ON m.organization_id = o.id AND m.user_id = u.id
    WHERE p.id = 'shared' AND p.url = ?
  `)
    .bind(userId, baseURL)
    .first<{
      organizationId: string;
      organization: string;
      email: string;
      role: string | null;
    }>();
  if (!identity) return null;
  return {
    db,
    userId,
    email: identity.email.trim().toLowerCase(),
    organizationId: identity.organizationId,
    organization: identity.organization,
    canCreate: identity.role === "owner" || identity.role === "admin",
  };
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

const authorizedInviter = `
  EXISTS (SELECT 1 FROM managed_app_access sender
    WHERE sender.app_id = i.app_id AND sender.user_id = i.inviter_id AND sender.role = 'admin')
`;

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

export const handleApps = async (request: Request, context: AppContext) => {
  if (request.method === "POST") {
    const status = await changeApps(context, await request.json().catch(() => null));
    if (status !== 200) return appError(status);
  } else if (request.method !== "GET") {
    return appError(405);
  }
  const state = await readApps(context);
  return state ? Response.json(state, { headers: noStore }) : appError(403);
};
