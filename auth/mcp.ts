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

const grants = `
  FROM managed_mcp m
  JOIN managed_app a ON a.id=m.app_id AND a.organization_id=m.organization_id
  JOIN managed_app_access g ON g.app_id=m.app_id AND g.user_id=m.user_id
  JOIN managed_account_scope s ON s.organization_id=m.organization_id AND s.url=m.origin
  JOIN user u ON u.id=m.user_id AND u.email_verified=1
  WHERE m.origin=? AND m.expires_at>? AND m.revoked=0
`;

// Browser approval stores a short-lived commitment. Only the terminal holding
// the independent, random verifier can activate it and use the read endpoint.
async function bridge(
  db: D1Database,
  origin: string,
  token: string,
  body: Record<string, unknown>,
  now: number,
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
      .prepare(`SELECT m.id, a.name ${grants} AND m.challenge=? AND m.digest IS NULL`)
      .bind(origin, now, code)
      .first<{ id: string; name: string }>();
    if (!grant) return deny();
    const expires = now + sessionMs;
    const updated = await db
      .prepare(
        "UPDATE managed_mcp SET digest=?,expires_at=? WHERE id=? AND digest IS NULL AND revoked=0 AND expires_at>?",
      )
      .bind(hash, expires, grant.id, now)
      .run();
    return updated.meta.changes ? json({ project: grant.name, expires }) : deny();
  }
  if (body.action === "logout") {
    await db
      .prepare("UPDATE managed_mcp SET revoked=1 WHERE digest=? AND origin=?")
      .bind(hash, origin)
      .run();
    return json({ ok: true });
  }
  if (body.action !== "read" || Object.keys(body).length !== 1) return deny();
  // Each projection is authorized in the same transaction. No project ID,
  // user ID, SQL fragment, or file path is accepted from a tool.
  const allowed = grants + " AND m.digest=?";
  const query = (sql: string) => db.prepare(sql).bind(origin, now, hash);
  const [project, builds, activity] = await db.batch([
    query(`SELECT a.name,a.slug,m.expires_at expires ${allowed}`),
    query(`SELECT platform,version,channel,source,created_at created,cache
      FROM managed_build WHERE app_id IN (SELECT m.app_id ${allowed})
      ORDER BY created_at DESC LIMIT 100`),
    query(`SELECT action,state,created_at created FROM managed_activity
      WHERE app_id IN (SELECT m.app_id ${allowed}) ORDER BY created_at DESC LIMIT 100`),
  ]);
  if (!project.results[0]) return deny();
  return json({
    asOf: new Date(now).toISOString(),
    project: project.results[0],
    builds: builds.results,
    activity: activity.results,
  });
}

export async function handleMcp(
  request: Request,
  db: D1Database,
  origin: string,
  session: () => Promise<AppContext | null>,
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
  if (auth !== null) return bridge(db, origin, auth, body, now);
  const browser = await session();
  if (!browser || typeof body.accountId !== "string") return deny();
  const context = selectAccount(browser, body.accountId);
  if (!context) return deny();
  const { userId, organizationId } = context;
  if (body.action === "approve") {
    const { appId, code } = body;
    if (
      typeof appId !== "string" ||
      typeof code !== "string" ||
      !/^\d{13}-[a-f0-9]{32}$/.test(code)
    )
      return deny();
    const issued = Number(code.slice(0, 13));
    if (issued > now + 15000 || now - issued >= pendingMs) return deny();
    const [, created] = await db.batch([
      db.prepare("DELETE FROM managed_mcp WHERE expires_at<=?").bind(now),
      db
        .prepare(`INSERT INTO managed_mcp (id,user_id,app_id,organization_id,origin,challenge,created_at,expires_at)
        SELECT ?,g.user_id,a.id,a.organization_id,s.url,?,?,?
        FROM managed_app a JOIN managed_app_access g ON g.app_id=a.id
        JOIN managed_account_scope s ON s.organization_id=a.organization_id
        WHERE g.user_id=? AND a.id=? AND s.url=? AND a.organization_id=?
        ON CONFLICT(challenge) DO NOTHING`)
        .bind(
          crypto.randomUUID(),
          code,
          now,
          issued + pendingMs,
          userId,
          appId,
          origin,
          organizationId,
        ),
    ]);
    if (!created.meta.changes) return deny();
  } else if (body.action === "revoke" && typeof body.id === "string") {
    const changed = await db
      .prepare(`UPDATE managed_mcp SET revoked=1
      WHERE id=? AND user_id=? AND organization_id=? AND origin=?`)
      .bind(body.id, userId, organizationId, origin)
      .run();
    if (!changed.meta.changes) return deny();
  } else if (body.action !== "list") return deny();
  const rows = await db
    .prepare(`SELECT m.id, a.name project, m.created_at created, m.expires_at expires,
    m.digest IS NULL pending ${grants} AND m.user_id=? AND m.organization_id=? ORDER BY m.created_at DESC`)
    .bind(origin, now, userId, organizationId)
    .all();
  return json({ connections: rows.results });
}
