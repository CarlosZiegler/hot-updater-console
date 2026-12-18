import type { D1Database } from "@cloudflare/workers-types";
import type { ConsoleAuthProvider } from "@hot-updater/console";

type ProfileContext = {
  db: D1Database;
  userId: string;
  sessionId: string;
  createdAt: number;
  providers: readonly ConsoleAuthProvider[];
  requiresGitHub: boolean;
  link(provider: ConsoleAuthProvider): Promise<Response>;
};

const send = (payload: unknown, status = 200) =>
  Response.json(payload, { status, headers: { "cache-control": "no-store" } });
const invalid = () => send({ error: "Invalid account change." }, 400);

function thumbnail(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 96000 ||
    !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    return false;
  try {
    const bytes = Uint8Array.from(atob(value.slice(22)), (c) => c.charCodeAt(0));
    const header = new DataView(bytes.buffer);
    return (
      header.getUint32(12) === 0x49484452 &&
      header.getUint32(16) === 128 &&
      header.getUint32(20) === 128 &&
      header.getUint32(bytes.length - 8) === 0x49454e44
    );
  } catch {
    return false;
  }
}

// The route has already verified the origin, workspace access and second factor.
export async function handleProfile(request: Request, context: ProfileContext) {
  const { db, userId, sessionId, providers, requiresGitHub } = context;
  const now = Date.now();
  if (request.method === "POST") {
    if (Number(request.headers.get("content-length")) > 100000) return invalid();
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return invalid();
    if (body.action === "save") {
      if (
        typeof body.name !== "string" ||
        !body.name.trim() ||
        body.name.length > 80 ||
        /[\u0000-\u001F\u007F]/.test(body.name)
      )
        return invalid();
      if (body.image !== undefined && body.image !== null && !thumbnail(body.image))
        return invalid();
      await db
        .prepare(
          "UPDATE user SET name=?, image=CASE WHEN ?=1 THEN ? ELSE image END,updated_at=? WHERE id=?",
        )
        .bind(body.name.trim(), Number(body.image !== undefined), body.image ?? null, now, userId)
        .run();
    } else if (body.action === "revoke" && typeof body.id === "string" && body.id !== sessionId) {
      const removed = await db
        .prepare("DELETE FROM session WHERE user_id=? AND id=? AND id<>?")
        .bind(userId, body.id, sessionId)
        .run();
      if (!removed.meta.changes) return invalid();
    } else if (body.action === "revokeOthers") {
      await db
        .prepare("DELETE FROM session WHERE user_id=? AND id<>?")
        .bind(userId, sessionId)
        .run();
    } else if (body.action === "link" || body.action === "unlink") {
      const provider = providers.find((p) => p === body.provider);
      if (!provider) return invalid();
      if (now - context.createdAt > 15 * 60000)
        return send({ error: "Sign in again before changing login methods." }, 403);
      if (body.action === "link") {
        const exists = await db
          .prepare("SELECT 1 FROM account WHERE user_id=? AND provider_id=?")
          .bind(userId, provider)
          .first();
        if (exists) return invalid();
        return context.link(provider);
      }
      const other = providers.find((p) => p !== provider);
      if (!other || (provider === "github" && requiresGitHub)) return invalid();
      // Require another enabled identity in the same statement, even for simultaneous requests.
      const removed = await db
        .prepare(`DELETE FROM account WHERE user_id=? AND provider_id=? AND EXISTS
        (SELECT 1 FROM account WHERE user_id=? AND provider_id=?)`)
        .bind(userId, provider, userId, other)
        .run();
      if (!removed.meta.changes) return invalid();
    } else return invalid();
  } else if (request.method !== "GET") return invalid();
  const [user, methods, sessions] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT name,email,image,created_at AS joined FROM user WHERE id=?").bind(userId),
    db.prepare("SELECT DISTINCT provider_id AS provider FROM account WHERE user_id=?").bind(userId),
    db
      .prepare(
        "SELECT id,user_agent AS agent,created_at AS created,expires_at AS expires FROM session WHERE user_id=? AND expires_at>? ORDER BY created_at DESC",
      )
      .bind(userId, now),
  ]);
  const linked = providers.filter((provider) =>
    methods.results.some((r) => r.provider === provider),
  );
  return send({
    user: user.results[0],
    methods: providers.map((provider) => ({
      provider,
      linked: linked.includes(provider),
      removable:
        linked.includes(provider) &&
        linked.length > 1 &&
        !(provider === "github" && requiresGitHub),
    })),
    sessions: sessions.results.map(({ id, ...row }) => ({ ...row, id, current: id === sessionId })),
  });
}
