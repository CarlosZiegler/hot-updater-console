import type { AppContext } from "./apps";

const kinds = [
  "appleTeam",
  "appStore",
  "certificate",
  "profile",
  "keystore",
  "googlePlay",
  "apns",
  "firebase",
];
const needsTeam = new Set(["appStore", "certificate", "profile", "apns"]);
const response = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
const deny = () => response({ error: "Access unavailable." }, 403);
const invalid = () => response({ error: "Invalid credential reference." }, 400);
const conflict = () =>
  response({ error: "Check the team, project and existing assignments." }, 409);

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function validReference(kind: string, value: unknown): value is string {
  if (typeof value !== "string" || value.length > 180) return false;
  if (kind === "appleTeam") return /^[A-Z0-9]{10}$/.test(value);
  // Only an alias on the build host or a 1Password item path. No URL
  // credentials, query strings, data URLs, file paths or key material.
  return (
    /^local:\/\/[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(value) ||
    /^op:\/\/[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}(?:\/[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}){1,2}$/.test(
      value,
    )
  );
}

// Recheck host membership in every statement. A project admin may not
// inspect or change an organization's shared credential directory.
const access = `EXISTS (
 SELECT 1 FROM member m JOIN managed_account_scope s ON s.organization_id=m.organization_id
 JOIN user u ON u.id=m.user_id AND u.email_verified=1
 WHERE m.organization_id=?1 AND m.user_id=?2 AND s.url=?3 AND m.role IN ('owner','admin')
)`;
const teamInUse = `EXISTS (
 SELECT 1 FROM managed_app_credential x JOIN managed_credential child ON x.credential_id=child.id
 WHERE x.organization_id=?1 AND x.app_id=?4 AND child.team IS NOT NULL
)`;

export async function handleCredentials(request: Request, context: AppContext) {
  const { db, organizationId, userId, baseURL } = context;
  const url = new URL(request.url);
  const accounts = url.searchParams.getAll("account");
  if (
    !context.canCreate ||
    request.method !== "POST" ||
    request.headers.has("authorization") ||
    url.origin !== baseURL ||
    request.headers.get("origin") !== baseURL ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json" ||
    accounts.length !== 1 ||
    accounts[0] !== organizationId
  )
    return deny();

  if (Number(request.headers.get("content-length")) > 2048) return invalid();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
  const { action, id, kind, label, reference, team, appId, previous } = body;
  const only = (...fields: string[]) =>
    Object.keys(body).every((key) => key === "action" || fields.includes(key));
  const scope = [organizationId, userId, baseURL];
  if (action === "add") {
    if (
      !only("kind", "label", "reference", "team") ||
      typeof kind !== "string" ||
      !kinds.includes(kind) ||
      typeof label !== "string" ||
      !/^[\p{L}\p{N}][\p{L}\p{N} ._()&-]{0,63}$/u.test(label) ||
      !validReference(kind, reference) ||
      (needsTeam.has(kind) ? !identifier(team) : team !== null)
    )
      return invalid();
    const change = await db
      .prepare(`
    INSERT INTO managed_credential (id,organization_id,kind,label,reference,team)
    SELECT ?4,?1,?5,?6,?7,?8 WHERE ${access}
    AND (?8 IS NULL OR EXISTS (SELECT 1 FROM managed_credential WHERE organization_id=?1 AND kind='appleTeam' AND id=?8))
    ON CONFLICT (organization_id,kind,reference) DO NOTHING
   `)
      .bind(...scope, crypto.randomUUID(), kind, label, reference, team)
      .run();
    if (!change.meta.changes) return conflict();
  } else if (action === "remove") {
    if (!only("id") || !identifier(id)) return invalid();
    const change = await db
      .prepare(`
    DELETE FROM managed_credential WHERE organization_id=?1 AND id=?4 AND ${access}
    AND NOT EXISTS (SELECT 1 FROM managed_app_credential WHERE credential_id=?4)
    AND NOT EXISTS (SELECT 1 FROM managed_credential WHERE team=?4)
   `)
      .bind(...scope, id)
      .run();
    if (!change.meta.changes) return conflict();
  } else if (action === "assign") {
    if (
      !only("appId", "kind", "id", "previous") ||
      !identifier(appId) ||
      typeof kind !== "string" ||
      !kinds.includes(kind) ||
      (previous !== null && !identifier(previous)) ||
      (id !== null && !identifier(id)) ||
      id === previous
    )
      return invalid();
    // An app can change its Apple team only after its team-specific
    // assignments have been removed. Compare the old selection on save.
    const change =
      id === null
        ? await db
            .prepare(`
     DELETE FROM managed_app_credential WHERE organization_id=?1 AND app_id=?4
     AND kind=?5 AND credential_id=?6 AND ${access} AND (?5!='appleTeam' OR NOT ${teamInUse})
   `)
            .bind(...scope, appId, kind, previous)
            .run()
        : await db
            .prepare(`
     INSERT INTO managed_app_credential (organization_id,app_id,kind,credential_id)
     SELECT ?1,?4,?5,?6 FROM managed_credential c
     JOIN managed_app a ON a.organization_id=c.organization_id AND a.id=?4
     WHERE c.organization_id=?1 AND c.id=?6 AND c.kind=?5 AND ${access}
     AND (SELECT credential_id FROM managed_app_credential WHERE app_id=?4 AND kind=?5) IS ?7
     AND (?5!='appleTeam' OR NOT ${teamInUse})
     AND (c.team IS NULL OR EXISTS (
       SELECT 1 FROM managed_app_credential x WHERE x.app_id=?4 AND x.kind='appleTeam' AND x.credential_id=c.team
     ))
     ON CONFLICT(app_id,kind) DO UPDATE SET credential_id=excluded.credential_id
    `)
            .bind(...scope, appId, kind, id, previous)
            .run();
    if (!change.meta.changes) return conflict();
  } else if (action !== "list" || !only()) return invalid();

  const [grant, entries, links] = await db.batch([
    db.prepare(`SELECT 1 WHERE ${access}`).bind(...scope),
    db
      .prepare(
        `SELECT id,kind,label,reference,team FROM managed_credential WHERE organization_id=?1 AND ${access} ORDER BY label COLLATE NOCASE,id`,
      )
      .bind(...scope),
    db
      .prepare(
        `SELECT app_id AS appId,credential_id AS id,kind FROM managed_app_credential WHERE organization_id=?1 AND ${access}`,
      )
      .bind(...scope),
  ]);
  return grant.results.length
    ? response({ entries: entries.results, links: links.results })
    : deny();
}
