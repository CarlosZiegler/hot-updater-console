import { managePush, pushStatus, type PushEnv } from "./push";
import type { D1Database } from "@cloudflare/workers-types";
import {
  createApp,
  getAppContext,
  lookupApp,
  readApps,
  selectAccount,
  type AppContext,
  type AppRole,
} from "./apps";

type Bindings = PushEnv & {
  APPLE_EVENTS_ENABLED?: string;
  MANAGED_APPLE_PROJECT?: string;
  AUTH_DB: D1Database;
  RELEASE_DB?: D1Database;
  PROJECT_VAULT_KEY?: string;
};
const result = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
const deny = () => result({ error: "Access unavailable." }, 403);
const invalid = () => result({ error: "Invalid operation." }, 400);
const encode = (data: Uint8Array) => btoa(Array.from(data, (b) => String.fromCharCode(b)).join(""));
const utf8 = (value: string) => new TextEncoder().encode(value);
const digest = async (value: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(value)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

// Bind each secret to one app, environment and name. Browser and CLI reads
// return only its label. Only a trusted service can open a sealed value.
export async function seal(master: string, context: string, value: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(master), (c) => c.charCodeAt(0)),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(context) },
    key,
    utf8(value),
  );
  return ["v1", encode(iv), encode(new Uint8Array(data))].join(".");
}

const operations = new Map<string, AppRole>([
  ["pushStatus", "viewer"],
  ["pushEnable", "admin"],
  ["pushPause", "admin"],
  ["pushCreate", "admin"],
  ["pushRevoke", "admin"],
  ["pushTest", "publisher"],
  ["details", "viewer"],
  ["pull", "developer"],
  ["set", "admin"],
  ["remove", "admin"],
  ["build", "developer"],
  ["submit", "publisher"],
  ["update", "publisher"],
  ["finish", "developer"],
]);

export async function appOperations(
  request: Request,
  env: Bindings,
  origin: string,
  session: () => Promise<AppContext | null>,
) {
  if (
    new URL(request.url).origin !== origin ||
    request.method !== "POST" ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return deny();
  const auth = request.headers.get("authorization");
  if (auth === null && request.headers.get("origin") !== origin) return deny();
  if (Number(request.headers.get("content-length")) > 90000) return invalid();
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || typeof body.action !== "string") return invalid();
  const { action, appId, environment, name, value, kind } = body;
  const db = env.AUTH_DB;
  const now = Date.now();
  let context: AppContext | null;
  let hash: string | null = null;
  if (auth !== null) {
    if (!/^Bearer [0-9a-f]{64}$/.test(auth)) return deny();
    hash = await digest(auth.slice(7));
    const who = await db
      .prepare("SELECT user_id FROM managed_cli WHERE digest=? AND expires_at>?")
      .bind(hash, now)
      .first<string>("user_id");
    context = who ? await getAppContext(db, origin, who) : null;
  } else context = await session();
  if (!context) return deny();
  const { userId } = context;
  const requested = new URL(request.url).searchParams.getAll("account");
  if (
    requested.length > 1 ||
    (body.accountId !== undefined && typeof body.accountId !== "string") ||
    (requested.length && body.accountId !== undefined && body.accountId !== requested[0])
  )
    return invalid();
  const accountId = body.accountId ?? requested[0];
  if (accountId !== undefined) {
    context = selectAccount(context, accountId);
    if (!context) return deny();
  } else if (operations.has(action) && typeof appId === "string" && context.accounts.length > 1) {
    // Older clients send only the app ID. Match it to a visible account and
    // still require the live app grant below for every read and write.
    const organization = await db
      .prepare(`
      SELECT a.organization_id FROM managed_app a
      JOIN managed_account_scope s ON s.organization_id = a.organization_id
      JOIN managed_app_access g ON g.app_id = a.id
      WHERE s.url = ? AND a.id = ? AND g.user_id = ?
    `)
      .bind(origin, appId, userId)
      .first<string>("organization_id");
    context = organization ? selectAccount(context, organization) : null;
    if (!context) return deny();
  }
  if (action === "pair" && !auth) {
    const challenge = body.challenge;
    if (
      typeof challenge !== "string" ||
      !/^[0-9a-f]{64}$/.test(challenge) ||
      !context.accounts.some((account) => account.canCreate || account.hasApps)
    )
      return deny();
    const expires = now + 8 * 60 * 60 * 1000;
    await db.batch([
      db.prepare("DELETE FROM managed_cli WHERE expires_at<=? OR user_id=?").bind(now, userId),
      db.prepare("INSERT INTO managed_cli VALUES (?,?,?)").bind(challenge, userId, expires),
    ]);
    return result({ expires });
  }
  if (action === "logout") {
    await db.prepare("DELETE FROM managed_cli WHERE user_id=?").bind(userId).run();
    return result({ ok: true });
  }
  if (action === "projects") {
    const data = await readApps(context);
    return data
      ? result({
          organization: data.organization,
          accountId: data.accountId,
          accounts: data.accounts.map(({ id, name }) => ({ id, name })),
          apps: data.apps.map(({ id, name, slug, role }) => ({ id, name, slug, role })),
        })
      : deny();
  }
  if (action === "create" && typeof name === "string" && typeof body.slug === "string") {
    const app = await createApp(context, name, body.slug);
    return app ? result(app) : result({ error: "Project unavailable." }, 409);
  }
  const minimum = operations.get(action);
  if (!minimum || typeof appId !== "string") return invalid();
  const app = await lookupApp(context, appId, minimum);
  if (!app) return deny();
  if (
    hash &&
    ["set", "remove", "pushEnable", "pushPause", "pushCreate", "pushRevoke", "pushTest"].includes(
      action,
    )
  )
    return deny();
  if (action === "pushStatus") return result(await pushStatus(env, appId));
  if (
    action === "pushEnable" ||
    action === "pushPause" ||
    action === "pushCreate" ||
    action === "pushRevoke" ||
    action === "pushTest"
  )
    return managePush(env, appId, action, userId, body.deviceId);
  const record = (event: string, state: string, id = crypto.randomUUID()) =>
    db
      .prepare("INSERT INTO managed_activity VALUES (?,?,?,?,?,?)")
      .bind(id, appId, event, state, now, userId);
  if (action === "details") {
    const [builds, activity, values, apple, events] = await Promise.all([
      db
        .prepare(
          "SELECT platform, version, channel, source, created_at AS created, cache FROM managed_build WHERE app_id=? ORDER BY created_at DESC LIMIT 100",
        )
        .bind(appId)
        .all(),
      db
        .prepare(
          "SELECT action,state,created_at AS created FROM managed_activity WHERE app_id=? ORDER BY created_at DESC LIMIT 30",
        )
        .bind(appId)
        .all(),
      app.role === "viewer"
        ? { results: [] }
        : db
            .prepare(
              "SELECT name,kind,environment,updated_at AS updated FROM managed_value WHERE app_id=? AND (kind='public' OR ?='admin') ORDER BY environment,name",
            )
            .bind(appId, app.role)
            .all(),
      env.RELEASE_DB?.prepare("SELECT summary FROM apple_release WHERE project_id=?")
        .bind(appId === env.MANAGED_APPLE_PROJECT ? "shared" : appId)
        .first<string>("summary")
        .catch(() => null),
      env.APPLE_EVENTS_ENABLED === "1"
        ? env.RELEASE_DB?.prepare(
            "SELECT event_type AS type, state, received_at AS received FROM apple_webhook_event WHERE project_id=? ORDER BY received_at DESC LIMIT 10",
          )
            .bind(appId)
            .all()
            .catch(() => null)
        : null,
    ]);
    let release = null;
    if (apple) {
      try {
        const summary = JSON.parse(apple);
        if (appId === env.MANAGED_APPLE_PROJECT && (summary.app ?? summary.apple?.app) !== "Pomina")
          throw new Error("Unrelated release");
        const { checkedAt, version, build, activeInternalBuild, delivery, storeState, selection } =
          summary.apple;
        if (
          Number.isSafeInteger(checkedAt) &&
          checkedAt > 0 &&
          checkedAt <= 8640000000000000 &&
          [version, build, activeInternalBuild, delivery, storeState, selection].every(
            (x) => x === null || (typeof x === "string" && /^[a-zA-Z0-9_.-]{1,60}$/.test(x)),
          )
        )
          release = {
            checkedAt,
            version,
            build,
            activeInternalBuild,
            delivery,
            storeState,
            selection,
          };
      } catch {
        /* An incomplete feed does not affect the project history. */
      }
    }
    return result({
      app,
      builds: builds.results,
      activity: activity.results,
      values: values.results,
      apple: release,
      events: events?.results ?? [],
    });
  }
  if (action === "build" || action === "submit" || action === "update") {
    if (
      !hash ||
      (action === "build" &&
        body.production === true &&
        !(await lookupApp(context, appId, "publisher")))
    )
      return deny();
    const id = crypto.randomUUID();
    await record(action, "started", id).run();
    return result({ id });
  }
  if (action === "finish") {
    if (!hash || typeof body.id !== "string" || typeof body.success !== "boolean") return invalid();
    const changed = await db
      .prepare(
        "UPDATE managed_activity SET state=? WHERE id=? AND user_id=? AND app_id=? AND state='started'",
      )
      .bind(body.success ? "completed" : "failed", body.id, userId, appId)
      .run();
    return changed.meta.changes ? result({ ok: true }) : deny();
  }
  if (
    typeof environment !== "string" ||
    !["development", "preview", "production"].includes(environment)
  )
    return invalid();
  if (action === "pull") {
    const data = await db
      .prepare(
        "SELECT name,value FROM managed_value WHERE app_id=? AND environment=? AND kind='public'",
      )
      .bind(appId, environment)
      .all();
    return result({ values: data.results });
  }
  if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]{0,79}$/.test(name)) return invalid();
  if (action === "remove") {
    await db.batch([
      db
        .prepare("DELETE FROM managed_value WHERE app_id=? AND environment=? AND name=?")
        .bind(appId, environment, name),
      record("configuration removed", "completed"),
    ]);
    return result({ ok: true });
  }
  if (
    action !== "set" ||
    typeof value !== "string" ||
    !value ||
    value.length > 65536 ||
    typeof kind !== "string" ||
    !["public", "secret", "credential"].includes(kind)
  )
    return invalid();
  if (kind === "public" && (!name.startsWith("EXPO_PUBLIC_") || /[\r\n\0]/.test(value)))
    return invalid();
  if (kind !== "public" && (name.startsWith("EXPO_PUBLIC_") || !env.PROJECT_VAULT_KEY))
    return invalid();
  const stored =
    kind === "public"
      ? value
      : await seal(env.PROJECT_VAULT_KEY!, JSON.stringify([appId, environment, name, kind]), value);
  await db.batch([
    db
      .prepare(
        "INSERT INTO managed_value VALUES (?,?,?,?,?,?) ON CONFLICT(app_id,environment,name) DO UPDATE SET kind=excluded.kind,value=excluded.value,updated_at=excluded.updated_at",
      )
      .bind(appId, environment, name, kind, stored, now),
    record("configuration saved", "completed"),
  ]);
  return result({ ok: true });
}
