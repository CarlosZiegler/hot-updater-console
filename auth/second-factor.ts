import { createOTP } from "@better-auth/utils/otp";
import {
  constantTimeEqual,
  generateRandomString,
  makeSignature,
  symmetricDecrypt,
  symmetricEncrypt,
} from "better-auth/crypto";
import type { D1Database } from "@cloudflare/workers-types";

type Context = {
  db: D1Database;
  userId: string;
  sessionId: string;
  email: string;
  origin: string;
  secret: string;
};

const minute = 60_000;
const period = 30_000;
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
const error = (status: number) => reply({ error: "Verification unavailable." }, status);

// The Better Auth credentials interceptor does not run on social OAuth callbacks.
// All managed authorization decisions check the authenticated database session.
const stateQuery = `
 SELECT s.created_at, f.id, f.setup_session, p.session_id AS proof, p.recovery_until
 FROM session s LEFT JOIN console_second_factor f ON f.user_id=s.user_id
 LEFT JOIN console_second_factor_session p ON p.session_id=s.id AND p.factor_id=f.id
 WHERE s.user_id=? AND s.id=? AND s.expires_at>?
`;

function state(db: D1Database, userId: string, sessionId: string) {
  return db.prepare(stateQuery).bind(userId, sessionId, Date.now()).first<{
    created_at: number;
    id: string | null;
    setup_session: string | null;
    proof: string | null;
    recovery_until: number | null;
  }>();
}

export async function needsSecondFactor(db: D1Database, userId: string, sessionId: string) {
  const row = await state(db, userId, sessionId);
  return !row || Boolean(row.id && !row.setup_session && !row.proof);
}

function derive(context: Context, factor: string, purpose: string) {
  return makeSignature(
    JSON.stringify(["console-2fa-v1", context.userId, factor, purpose]),
    context.secret,
  );
}

async function makeCodes(context: Context, id: string) {
  const codes = Array.from({ length: 8 }, () => generateRandomString(24, "A-Z", "0-9"));
  const hashes = await Promise.all(codes.map((code) => derive(context, id, "recovery-" + code)));
  return {
    codes: codes.map((code) => code.match(/.{4}/g)!.join("-")),
    hashes: JSON.stringify(hashes),
  };
}

async function begin(context: Context, now: number) {
  const { db, userId, sessionId, email } = context;
  const id = crypto.randomUUID();
  const seed = generateRandomString(32);
  const encrypted = await symmetricEncrypt({ key: await derive(context, id, "seed"), data: seed });
  const { codes, hashes } = await makeCodes(context, id);
  const saved = await db
    .prepare(`
    INSERT INTO console_second_factor(user_id,id,encrypted_seed,recovery_hashes,setup_session,setup_until,revision)
    SELECT ?,?,?,?,?,?,? FROM session WHERE id=? AND user_id=? AND expires_at>?
    ON CONFLICT(user_id) DO UPDATE SET id=excluded.id, encrypted_seed=excluded.encrypted_seed,
      recovery_hashes=excluded.recovery_hashes, setup_session=excluded.setup_session,
      setup_until=excluded.setup_until, revision=excluded.revision
    WHERE console_second_factor.setup_session IS NOT NULL
  `)
    .bind(userId, id, encrypted, hashes, sessionId, now + 10 * minute, id, sessionId, userId, now)
    .run();
  if (!saved.meta.changes) return error(409);
  return reply({ uri: createOTP(seed).url("Hot Updater", email), codes });
}

type Factor = {
  id: string;
  encrypted_seed: string;
  recovery_hashes: string;
  last_step: number;
  revision: string;
};

// One shared account budget even when several browsers try in parallel.
async function reserve(context: Context, id: string, now: number) {
  return context.db
    .prepare(`
    UPDATE console_second_factor SET
      attempts=CASE WHEN window_start<=? THEN 1 ELSE attempts+1 END,
      window_start=CASE WHEN window_start<=? THEN ? ELSE window_start END
    WHERE user_id=? AND id=? AND (window_start<=? OR attempts<5)
    RETURNING id,encrypted_seed,recovery_hashes,last_step,revision
  `)
    .bind(now - minute, now - minute, now, context.userId, id, now - minute)
    .first<Factor>();
}

async function verify(
  context: Context,
  record: Factor,
  code: string,
  now: number,
  canRecover: boolean,
) {
  if (/^[0-9]{6}$/.test(code)) {
    const seed = await symmetricDecrypt({
      key: await derive(context, record.id, "seed"),
      data: record.encrypted_seed,
    });
    const otp = createOTP(seed);
    const step = Math.floor(now / period);
    let matched = -1;
    for (const candidate of [step - 1, step, step + 1]) {
      if (constantTimeEqual(await otp.hotp(candidate), code)) matched = candidate;
    }
    if (matched > record.last_step)
      return { step: matched, hashes: record.recovery_hashes, recovery: false };
  }
  if (canRecover && /^[A-Z0-9]{24}$/.test(code)) {
    const digest = await derive(context, record.id, "recovery-" + code);
    const hashes = JSON.parse(record.recovery_hashes) as string[];
    const remaining = hashes.filter((hash) => !constantTimeEqual(hash, digest));
    if (remaining.length < hashes.length)
      return { step: record.last_step, hashes: JSON.stringify(remaining), recovery: true };
  }
  return null;
}

export async function handleSecondFactor(request: Request, context: Context) {
  const { db, origin, userId, sessionId } = context;
  if (
    request.method !== "POST" ||
    new URL(request.url).origin !== origin ||
    request.headers.get("origin") !== origin ||
    request.headers.has("authorization") ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json" ||
    Number(request.headers.get("content-length")) > 1024
  )
    return error(403);
  const input = (await request.json().catch(() => null)) as {
    action?: unknown;
    code?: unknown;
  } | null;
  const action = input?.action;
  const row = await state(db, userId, sessionId);
  if (!row) return error(401);
  const now = Date.now();
  const active = !!row.id && row.setup_session === null;
  const recovered = !!row.proof && (row.recovery_until ?? 0) > now;
  if (active && !row.proof && action !== "challenge") return error(403);
  if (action === "status") return reply({ enabled: active, recovered });
  if (action === "begin") {
    if (active) return error(409);
    if (now - row.created_at > 15 * minute) return error(401);
    return begin(context, now);
  }
  if (
    action !== "activate" &&
    action !== "challenge" &&
    action !== "disable" &&
    action !== "regenerate"
  )
    return error(400);
  if (!row.id || (action === "activate" ? active || row.setup_session !== sessionId : !active))
    return error(409);
  if (action === "challenge" && row.proof) return error(409);
  const record = await reserve(context, row.id, now);
  if (!record) return error(429);
  const code =
    typeof input?.code === "string" ? input.code.trim().toUpperCase().replace(/[- ]/g, "") : "";
  const result =
    action === "disable" && recovered && !code
      ? { step: record.last_step, hashes: record.recovery_hashes, recovery: false }
      : await verify(context, record, code, now, action !== "activate");
  if (!result) return error(400);
  const replacement = action === "regenerate" ? await makeCodes(context, row.id) : null;
  // The revision makes consuming the proof and committing its consequences one
  // conditional D1 batch, even when two requests checked the same valid code.
  const revision = crypto.randomUUID();
  const update = db
    .prepare(`
    UPDATE console_second_factor SET last_step=?, recovery_hashes=?, revision=?,
        attempts=0, window_start=0, setup_session=NULL, setup_until=0
    WHERE user_id=? AND id=? AND revision=?
      AND (setup_session IS NULL OR (setup_session=? AND setup_until>?))
      AND EXISTS (SELECT 1 FROM session WHERE id=? AND user_id=? AND expires_at>?)
  `)
    .bind(
      result.step,
      replacement?.hashes ?? result.hashes,
      revision,
      userId,
      row.id,
      record.revision,
      sessionId,
      now,
      sessionId,
      userId,
      now,
    );
  const statements = [update];
  const changed = "SELECT user_id FROM console_second_factor WHERE user_id=? AND revision=?";
  if (action === "activate" || action === "disable") {
    statements.push(
      db
        .prepare(`DELETE FROM session WHERE user_id IN (${changed}) AND id<>?`)
        .bind(userId, revision, sessionId),
      db.prepare(`DELETE FROM managed_cli WHERE user_id IN (${changed})`).bind(userId, revision),
      db
        .prepare(`DELETE FROM managed_mcp_directory WHERE user_id IN (${changed})`)
        .bind(userId, revision),
      db.prepare(`DELETE FROM managed_mcp WHERE user_id IN (${changed})`).bind(userId, revision),
    );
  }
  if (action === "disable") {
    statements.push(
      db
        .prepare("DELETE FROM console_second_factor WHERE user_id=? AND revision=?")
        .bind(userId, revision),
    );
  } else {
    statements.push(
      db
        .prepare(`
      INSERT INTO console_second_factor_session(session_id,factor_id,recovery_until)
      SELECT ?,id,? FROM console_second_factor WHERE user_id=? AND revision=?
      ON CONFLICT(session_id) DO UPDATE SET recovery_until=excluded.recovery_until
    `)
        .bind(
          sessionId,
          result.recovery && action === "challenge" ? now + 5 * minute : 0,
          userId,
          revision,
        ),
    );
  }
  const [committed] = await db.batch(statements);
  if (!committed.meta.changes) return error(409);
  return reply({
    enabled: action !== "disable",
    recovered: result.recovery && action === "challenge",
    codes: replacement?.codes,
  });
}
