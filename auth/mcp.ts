import { appleReleases, type ReleaseBindings } from "./apple-releases";
import type { D1Database } from "@cloudflare/workers-types";
import { selectAccount, type AppContext } from "./apps";

const pendingMs = 3 * 60_000;
const sessionMs = 8 * 60 * 60_000;
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const deny = () => json({ error: "Connection unavailable." }, 403);

async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

type Scope = "project" | "organization" | "global";
const stores = ["managed_mcp", "managed_mcp_directory"] as const;
// Scope only narrows current access at this host. Never treat a saved grant
// as evidence of membership, even when listing all projects.
const visible = `
 FROM managed_app a
 JOIN organization o ON o.id=a.organization_id
 JOIN managed_app_access g ON g.app_id=a.id
 JOIN managed_account_scope s ON s.organization_id=o.id
 JOIN user u ON u.id=g.user_id AND u.email_verified=1`;
const grants = `${visible}
 JOIN managed_mcp_connection m ON m.user_id=g.user_id AND m.origin=s.url
 AND (m.scope='global' OR m.organization_id=o.id)
 AND (m.scope<>'project' OR m.app_id=a.id)
 WHERE m.origin=? AND m.expires_at>? AND m.revoked=0`;

async function read(
  db: D1Database,
  origin: string,
  now: number,
  hash: string,
  body: Record<string, unknown>,
  env: ReleaseBindings,
) {
  if (Object.keys(body).some((k) => !["action", "organization", "project"].includes(k)))
    return deny();
  const { organization, project } = body;
  for (const slug of [organization, project]) {
    if (slug !== undefined && (typeof slug !== "string" || !slug || slug.length > 128))
      return deny();
  }
  if (project !== undefined && !organization) return deny();
  const allowed = `WITH allowed AS (SELECT a.id,a.slug,a.name,o.slug organization,o.name organizationName,m.scope,m.expires_at expires
   ${grants} AND m.digest=? AND (? IS NULL OR o.slug=?) AND (? IS NULL OR a.slug=?))`;
  const query = (sql: string) =>
    db
      .prepare(allowed + sql)
      .bind(
        origin,
        now,
        hash,
        organization ?? null,
        organization ?? null,
        project ?? null,
        project ?? null,
      );
  const [projects, builds, activity] = await db.batch<Record<string, unknown>>([
    query(
      "SELECT id,name,slug,organization,organizationName,scope,expires FROM allowed ORDER BY organization,slug",
    ),
    query(`SELECT a.organization,a.slug project,b.platform,b.version,b.channel,b.source,b.created_at created,b.cache
 FROM managed_build b JOIN allowed a ON a.id=b.app_id ORDER BY b.created_at DESC LIMIT 100`),
    query(`SELECT a.organization,a.slug project,t.action,t.state,t.created_at created,c.duration_seconds durationSeconds,c.cache_hits cacheHits,c.cache_tasks cacheTasks
 FROM managed_activity t JOIN allowed a ON a.id=t.app_id LEFT JOIN managed_ci_run c ON c.activity_id=t.id ORDER BY t.created_at DESC LIMIT 100`),
  ]);
  const first = projects.results[0];
  if (!first) return deny();
  const asOf = new Date(now).toISOString();
  const reports = await appleReleases(
    env,
    projects.results.map((row) => String(row.id)),
  );
  const apple = projects.results.flatMap(({ id, organization, slug }) => {
    const report = reports.get(String(id));
    return report ? [{ organization, project: slug, ...report }] : [];
  });
  const activityRows = activity.results.map(
    ({ durationSeconds, cacheHits, cacheTasks, ...event }) =>
      durationSeconds == null ? event : { ...event, durationSeconds, cacheHits, cacheTasks },
  );
  if (first.scope === "project") {
    // Keep the original payload for existing clients.
    const withoutTags = ({ organization: _, project: __, ...row }: Record<string, unknown>) => row;
    return json({
      asOf,
      project: { name: first.name, slug: first.slug, expires: first.expires },
      builds: builds.results.map(withoutTags),
      activity: activityRows.map(withoutTags),
      apple,
    });
  }
  return json({
    asOf,
    scope: first.scope,
    expires: first.expires,
    apps: projects.results.map(({ name, slug, organization, organizationName }) => ({
      name,
      slug,
      organization,
      organizationName,
    })),
    builds: builds.results,
    activity: activityRows,
    apple,
  });
}

async function bridge(
  db: D1Database,
  origin: string,
  token: string,
  body: Record<string, unknown>,
  now: number,
  env: ReleaseBindings,
) {
  if (!/^Bearer hu_mcp_[a-f0-9]{64}$/.test(token)) return deny();
  const proof = token.slice(7);
  const hash = await digest(proof);
  if (body.action === "exchange") {
    const issued = body.issued;
    if (
      typeof issued !== "number" ||
      !Number.isSafeInteger(issued) ||
      issued > now + 15000 ||
      now - issued >= pendingMs
    )
      return deny();
    const code = issued + "-" + (await digest("pair:" + issued + ":" + proof)).slice(0, 32);
    const grant = await db
      .prepare(
        `SELECT m.id,m.scope,a.name,o.name organization ${grants} AND m.challenge=? AND m.digest IS NULL LIMIT 1`,
      )
      .bind(origin, now, code)
      .first<{ id: string; scope: Scope; name: string; organization: string }>();
    if (!grant) return deny();
    const expires = now + sessionMs;
    const table = grant.scope === "project" ? stores[0] : stores[1];
    const updated = await db
      .prepare(
        `UPDATE ${table} SET digest=?,expires_at=? WHERE id=? AND digest IS NULL AND revoked=0 AND expires_at>?`,
      )
      .bind(hash, expires, grant.id, now)
      .run();
    if (!updated.meta.changes) return deny();
    return grant.scope === "project"
      ? json({ project: grant.name, expires })
      : json({
          scope: grant.scope,
          expires,
          ...(grant.scope === "organization" ? { organization: grant.organization } : {}),
        });
  }
  if (body.action === "logout") {
    await db.batch(
      stores.map((table) =>
        db.prepare(`UPDATE ${table} SET revoked=1 WHERE digest=? AND origin=?`).bind(hash, origin),
      ),
    );
    return json({ ok: true });
  }
  return body.action === "read" ? read(db, origin, now, hash, body, env) : deny();
}

async function approve(context: AppContext, body: Record<string, unknown>, now: number) {
  const { db, userId, baseURL, organizationId } = context;
  const { code, appId, scope = "project" } = body;
  if (typeof code !== "string" || !/^\d{13}-[a-f0-9]{32}$/.test(code)) return false;
  if (scope !== "project" && scope !== "organization" && scope !== "global") return false;
  if (scope === "project" ? typeof appId !== "string" : appId !== undefined) return false;
  const issued = Number(code.slice(0, 13));
  if (issued > now + 15000 || now - issued >= pendingMs) return false;
  // Check both tables and create at most one approval per code in this transaction.
  const insert =
    scope === "project"
      ? `INSERT INTO managed_mcp(id,user_id,app_id,organization_id,origin,challenge,created_at,expires_at)
 SELECT ?1,g.user_id,a.id,o.id,s.url,?2,?3,?4`
      : `INSERT INTO managed_mcp_directory(id,user_id,scope,organization_id,origin,challenge,created_at,expires_at)
 SELECT ?1,g.user_id,?7,CASE WHEN ?7='organization' THEN o.id END,s.url,?2,?3,?4`;
  const create = db
    .prepare(`${insert} ${visible}
 WHERE g.user_id=?5 AND s.url=?6
 AND ${scope === "project" ? "a.id=?7 AND o.id=?8" : "(?7='global' OR o.id=?8)"}
 AND NOT EXISTS (SELECT 1 FROM managed_mcp_connection WHERE challenge=?2) LIMIT 1`)
    .bind(
      crypto.randomUUID(),
      code,
      now,
      issued + pendingMs,
      userId,
      baseURL,
      scope === "project" ? appId : scope,
      organizationId,
    );
  const results = await db.batch([
    ...stores.map((table) => db.prepare(`DELETE FROM ${table} WHERE expires_at<=?`).bind(now)),
    create,
  ]);
  return Boolean(results.at(-1)?.meta.changes);
}
export async function handleMcp(
  request: Request,
  db: D1Database,
  origin: string,
  session: () => Promise<AppContext | null>,
  env: ReleaseBindings,
) {
  if (
    request.method !== "POST" ||
    new URL(request.url).origin !== origin ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json" ||
    Number(request.headers.get("content-length")) > 2048
  )
    return deny();
  const auth = request.headers.get("authorization");
  if (auth !== null ? request.headers.has("origin") : request.headers.get("origin") !== origin)
    return deny();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return deny();
  const now = Date.now();
  if (auth !== null) return bridge(db, origin, auth, body, now, env);
  const browser = await session();
  if (!browser || typeof body.accountId !== "string") return deny();
  const context = selectAccount(browser, body.accountId);
  if (!context) return deny();
  const { userId, organizationId } = context;
  if (body.action === "approve") {
    if (!(await approve(context, body, now))) return deny();
  } else if (body.action === "revoke" && typeof body.id === "string") {
    const result = await db.batch(
      stores.map((table) =>
        db
          .prepare(`UPDATE ${table} SET revoked=1
 WHERE id=? AND user_id=? AND (organization_id=? OR organization_id IS NULL) AND origin=?`)
          .bind(body.id, userId, organizationId, origin),
      ),
    );
    if (!result.some((r) => r.meta.changes)) return deny();
  } else if (body.action !== "list") return deny();
  // Global grants remain visible and revocable from any authorized organization.
  const rows = await db
    .prepare(`SELECT m.id,m.scope,a.name project,o.name organization,m.created_at created,m.expires_at expires,m.digest IS NULL pending
 FROM managed_mcp_connection m LEFT JOIN managed_app a ON a.id=m.app_id AND a.organization_id=m.organization_id
 LEFT JOIN organization o ON o.id=m.organization_id
 WHERE m.origin=? AND m.expires_at>? AND m.revoked=0 AND m.user_id=? AND (m.scope='global' OR m.organization_id=?)
 AND (m.scope<>'project' OR EXISTS (SELECT 1 FROM managed_app_access g WHERE g.app_id=m.app_id AND g.user_id=m.user_id))
 ORDER BY m.created_at DESC`)
    .bind(origin, now, userId, organizationId)
    .all();
  return json({ connections: rows.results });
}
