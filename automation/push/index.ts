import { projectCredentials, type ProviderBindings } from "./provider-bindings";
import { nativeState, sendNative, type ProviderState } from "./native";
import {
  PushConfigError,
  decryptString,
  encryptString,
  importPushKey,
  messageAad,
  sha256Hex,
  tokenAad,
} from "./crypto";
import { validateData, type MessageData } from "./data";
import {
  RECEIPT_DELAY_SECONDS,
  fetchExpoReceipt,
  isValidExpoPushToken,
  resolveExpoAccessToken,
  sendExpoPush,
} from "./expo";

export interface Env extends ProviderBindings {
  PUSH_DB: D1Database;
  QUEUE: Queue<QueueJob>;
  PUSH_KEY?: string;
  EXPO_ACCESS_TOKENS?: string;
  EXPO_PUSH_APPS?: string;
  PUSH_ENABLED?: string;
  PUSH_PROJECT_CONTROLS?: string;
  PUSH_RATE_LIMIT_PER_MIN?: string;
}

export type QueueJob =
  | { type: "send"; appId: string; requestId: string }
  | { type: "receipt"; appId: string; requestId: string; ticketId: string };

export interface StatusRecentItem {
  state: string;
  created: number;
  id: string;
}

function expoAllowed(env: Env, appId: string) {
  return env.EXPO_PUSH_APPS?.split(",").some((value) => value.trim() === appId) === true;
}
async function providersFor(env: Env, appId: string) {
  const [apns, fcm] = await Promise.all([
    nativeState(projectCredentials(env, appId, "apns"), appId, "apns"),
    nativeState(projectCredentials(env, appId, "fcm"), appId, "fcm"),
  ]);
  return { apns, fcm, expo: expoAllowed(env, appId) };
}
export interface StatusResponse {
  providers: { apns: ProviderState; fcm: ProviderState; expo: boolean };
  enabled: boolean;
  devices: number;
  recent: StatusRecentItem[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 2000;
const MAX_PAYLOAD_BYTES = 3500;
const RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_PER_MIN = 60;
const MAX_RATE_LIMIT_PER_MIN = 10_000;
const RECENT_STATUS_LIMIT = 20;

function jsonResponse(
  body: Record<string, unknown> | StatusResponse,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function isEnabled(env: Env): boolean {
  return env.PUSH_ENABLED === "1";
}

async function allowsSending(env: Env, id: unknown) {
  if (!isEnabled(env)) return false;
  if (env.PUSH_PROJECT_CONTROLS === "0") return true;
  const appId = validateUuid(id);
  return (
    !!appId &&
    !!(await env.PUSH_DB.prepare("SELECT 1 FROM push_enabled_app WHERE app_id=?")
      .bind(appId)
      .first())
  );
}

async function settings(env: Env, data: Record<string, unknown>) {
  const appId = validateUuid(data.appId);
  if (!appId || typeof data.enabled !== "boolean")
    return jsonResponse({ error: "invalid_input" }, 400);
  if (!isEnabled(env) || env.PUSH_PROJECT_CONTROLS === "0")
    return jsonResponse({ error: "service_paused" }, 503);
  if (data.enabled) {
    const providers = await providersFor(env, appId);
    if (!providers.expo && providers.apns !== "configured" && providers.fcm !== "configured")
      return jsonResponse({ error: "provider_unavailable" }, 409);
    await env.PUSH_DB.prepare("INSERT OR IGNORE INTO push_enabled_app VALUES (?)")
      .bind(appId)
      .run();
  } else
    await env.PUSH_DB.batch([
      env.PUSH_DB.prepare("DELETE FROM push_enabled_app WHERE app_id=?").bind(appId),
      env.PUSH_DB.prepare(
        "UPDATE push_deliveries SET state='disabled',payload_enc=NULL WHERE app_id=? AND state='queued'",
      ).bind(appId),
    ]);
  return jsonResponse({ ok: true });
}

function getRateLimitPerMin(env: Env): number {
  const raw = env.PUSH_RATE_LIMIT_PER_MIN;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_RATE_LIMIT_PER_MIN;
  }
  if (!/^\d+$/.test(raw)) {
    return DEFAULT_RATE_LIMIT_PER_MIN;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return DEFAULT_RATE_LIMIT_PER_MIN;
  }
  return Math.min(parsed, MAX_RATE_LIMIT_PER_MIN);
}

function validateUuid(value: unknown): string | null {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

function validateDeviceId(value: unknown): string | null {
  if (typeof value !== "string" || !DEVICE_ID_PATTERN.test(value)) {
    return null;
  }
  return value;
}

function validateToken(value: unknown, provider: unknown): string | null {
  if (typeof value !== "string") return null;
  if (provider === "apns" && /^[0-9a-fA-F]{32,512}$/.test(value))
    return "apns:" + value.toLowerCase();
  if (provider === "fcm" && /^[A-Za-z0-9:_-]{16,4096}$/.test(value)) return "fcm:" + value;
  if (provider !== "expo") return null;
  if (typeof value !== "string" || !isValidExpoPushToken(value)) {
    return null;
  }
  return value;
}

function validateMessageText(value: unknown, maxChars: number): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxChars ||
    value.trim().length === 0 ||
    value.includes("\0")
  ) {
    return null;
  }
  return value;
}

async function readJsonObject(
  request: Request,
): Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }
> {
  let text: string;
  if (!request.body) {
    text = await request.text();
    if (new TextEncoder().encode(text).byteLength > MAX_REQUEST_BYTES) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
  } else {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > MAX_REQUEST_BYTES) {
          await reader.cancel();
          return { ok: false, status: 413, error: "payload_too_large" };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "invalid_body" };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

async function consumeRateLimit(
  db: D1Database,
  appId: string,
  scope: "send" | "register",
  limit: number,
  now: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const windowStart = Math.floor(now / RATE_WINDOW_MS) * RATE_WINDOW_MS;
  const result = await db
    .prepare(
      `INSERT INTO push_rate_limits (app_id, scope, window_start, count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(app_id, scope, window_start) DO UPDATE SET
         count = count + 1
       WHERE count < ?`,
    )
    .bind(appId, scope, windowStart, limit)
    .run();

  const allowed = (result.meta?.changes ?? 0) > 0;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + RATE_WINDOW_MS - now) / 1000));
  return { allowed, retryAfterSeconds };
}

async function subjectHash(env: Env, appId: string, subject: unknown) {
  if (typeof subject !== "string" || !/^[a-zA-Z0-9._:-]{1,160}$/.test(subject) || !env.PUSH_KEY)
    return null;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.PUSH_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tag = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(JSON.stringify(["push-user-v1", appId, subject])),
  );
  return btoa(String.fromCharCode(...new Uint8Array(tag)));
}

async function handleRegister(body: Record<string, unknown>, env: Env): Promise<Response> {
  if (!(await allowsSending(env, body.appId))) {
    return jsonResponse({ error: "push_disabled" }, 503);
  }

  const appId = validateUuid(body.appId);
  const deviceId = validateDeviceId(body.deviceId);
  const token = validateToken(body.token, body.provider);
  if (!appId || !deviceId || !token) {
    return jsonResponse({ error: "invalid_input" }, 400);
  }

  if (
    (body.provider === "fcm" || body.provider === "apns") &&
    (await nativeState(projectCredentials(env, appId, body.provider), appId, body.provider)) !==
      "configured"
  )
    return jsonResponse({ error: "provider_unavailable" }, 503);
  if (body.provider === "expo" && !expoAllowed(env, appId))
    return jsonResponse({ error: "provider_disabled" }, 403);
  const subject = await subjectHash(env, appId, body.subject);
  if (body.subject !== undefined && !subject)
    return jsonResponse({ error: "invalid_subject" }, 400);
  let key: CryptoKey;
  try {
    key = await importPushKey(env.PUSH_KEY);
  } catch (err) {
    if (err instanceof PushConfigError) {
      return jsonResponse({ error: "service_misconfigured" }, 503);
    }
    return jsonResponse({ error: "internal_error" }, 500);
  }

  const now = Date.now();
  const limit = getRateLimitPerMin(env) * 2;
  const rate = await consumeRateLimit(env.PUSH_DB, appId, "register", limit, now);
  if (!rate.allowed) {
    return jsonResponse({ error: "rate_limited" }, 429, {
      "Retry-After": String(rate.retryAfterSeconds),
    });
  }

  const registrationId = crypto.randomUUID();
  const tokenEnc = await encryptString(key, token, tokenAad(appId, deviceId));

  const tokenHash = await sha256Hex(JSON.stringify([appId, token]));
  // Remove a stale installation for this token and replace the registration atomically.
  await env.PUSH_DB.batch([
    env.PUSH_DB.prepare(
      "DELETE FROM push_devices WHERE app_id=? AND token_hash=? AND device_id<>?",
    ).bind(appId, tokenHash, deviceId),
    env.PUSH_DB.prepare(
      `INSERT INTO push_devices (app_id,device_id,registration_id,token_enc,created_at,updated_at,subject_hash,token_hash)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(app_id,device_id) DO UPDATE SET
       registration_id=CASE WHEN token_hash=excluded.token_hash AND subject_hash IS excluded.subject_hash THEN registration_id ELSE excluded.registration_id END,
       token_enc=excluded.token_enc,updated_at=excluded.updated_at,subject_hash=excluded.subject_hash,token_hash=excluded.token_hash`,
    ).bind(appId, deviceId, registrationId, tokenEnc, now, now, subject, tokenHash),
  ]);
  return jsonResponse({ ok: true }, 200);
}

async function handleUnregister(body: Record<string, unknown>, env: Env): Promise<Response> {
  if (!isEnabled(env)) {
    return jsonResponse({ error: "push_disabled" }, 503);
  }

  const appId = validateUuid(body.appId);
  const deviceId = validateDeviceId(body.deviceId);
  if (!appId || !deviceId) {
    return jsonResponse({ error: "invalid_input" }, 400);
  }

  if (body.subject !== undefined) {
    const subject = await subjectHash(env, appId, body.subject);
    if (!subject) return jsonResponse({ error: "invalid_subject" }, 400);
    await env.PUSH_DB.prepare(
      "DELETE FROM push_devices WHERE app_id=? AND device_id=? AND subject_hash=?",
    )
      .bind(appId, deviceId, subject)
      .run();
    return jsonResponse({ ok: true });
  }
  const result = await env.PUSH_DB.prepare(
    "DELETE FROM push_devices WHERE app_id = ? AND device_id = ?",
  )
    .bind(appId, deviceId)
    .run();

  return jsonResponse({ ok: true, removed: (result.meta?.changes ?? 0) > 0 }, 200);
}

async function sendUser(body: Record<string, unknown>, env: Env) {
  const appId = validateUuid(body.appId);
  const parent = validateUuid(body.requestId);
  if (
    !appId ||
    !parent ||
    !validateMessageText(body.title, MAX_TITLE_CHARS) ||
    !validateMessageText(body.body, MAX_BODY_CHARS) ||
    validateData(body.data) === null
  )
    return jsonResponse({ error: "invalid_input" }, 400);
  if (!(await allowsSending(env, appId))) return jsonResponse({ error: "push_disabled" }, 503);
  const subject = await subjectHash(env, appId, body.subject);
  if (!subject) return jsonResponse({ error: "invalid_subject" }, 400);
  const rows = await env.PUSH_DB.prepare(
    "SELECT device_id,registration_id FROM push_devices WHERE app_id=? AND subject_hash=? ORDER BY device_id LIMIT 17",
  )
    .bind(appId, subject)
    .all<{ device_id: string; registration_id: string }>();
  if (rows.results.length > 16) return jsonResponse({ error: "too_many_devices" }, 409);
  const deliveries = [];
  for (const device of rows.results) {
    const hex = await sha256Hex(JSON.stringify([appId, subject, parent, device.device_id]));
    const requestId = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      "8" + hex.slice(13, 16),
      "a" + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join("-");
    const response = await handleSend(
      { ...body, deviceId: device.device_id, requestId },
      env,
      device.registration_id,
    );
    deliveries.push({ requestId, status: response.status });
  }
  return jsonResponse({ deliveries }, 202);
}

async function handleSend(
  body: Record<string, unknown>,
  env: Env,
  expectedRegistration?: string,
): Promise<Response> {
  if (!(await allowsSending(env, body.appId))) {
    return jsonResponse({ error: "push_disabled" }, 503);
  }

  const appId = validateUuid(body.appId);
  const deviceId = validateDeviceId(body.deviceId);
  const requestId = validateUuid(body.requestId);
  const title = validateMessageText(body.title, MAX_TITLE_CHARS);
  const messageBody = validateMessageText(body.body, MAX_BODY_CHARS);
  const data = validateData(body.data);
  if (!appId || !deviceId || !requestId || !title || !messageBody || data === null) {
    return jsonResponse({ error: "invalid_input" }, 400);
  }

  const serializedPayload = JSON.stringify({ title, body: messageBody, data });
  if (new TextEncoder().encode(serializedPayload).byteLength > MAX_PAYLOAD_BYTES) {
    return jsonResponse({ error: "payload_too_large" }, 400);
  }

  let key: CryptoKey;
  try {
    key = await importPushKey(env.PUSH_KEY);
  } catch (err) {
    if (err instanceof PushConfigError) {
      return jsonResponse({ error: "service_misconfigured" }, 503);
    }
    return jsonResponse({ error: "internal_error" }, 500);
  }

  const payloadHash = await sha256Hex(
    `${appId}\0${deviceId}\0${title}\0${messageBody}${data ? `\0${JSON.stringify(data)}` : ""}`,
  );

  const existing = await env.PUSH_DB.prepare(
    "SELECT state, payload_hash FROM push_deliveries WHERE app_id = ? AND request_id = ?",
  )
    .bind(appId, requestId)
    .first<{ state: string; payload_hash: string }>();

  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      return jsonResponse({ error: "idempotency_conflict" }, 409);
    }
    return jsonResponse(
      { ok: true, id: requestId, state: existing.state, deduplicated: true },
      200,
    );
  }

  const device = await env.PUSH_DB.prepare(
    "SELECT registration_id FROM push_devices WHERE app_id = ? AND device_id = ?",
  )
    .bind(appId, deviceId)
    .first<{ registration_id: string }>();

  if (!device || (expectedRegistration && device.registration_id !== expectedRegistration)) {
    return jsonResponse({ error: "device_not_registered" }, 404);
  }

  const now = Date.now();
  const limit = getRateLimitPerMin(env);
  const rate = await consumeRateLimit(env.PUSH_DB, appId, "send", limit, now);
  if (!rate.allowed) {
    return jsonResponse({ error: "rate_limited" }, 429, {
      "Retry-After": String(rate.retryAfterSeconds),
    });
  }

  const payloadEnc = await encryptString(key, serializedPayload, messageAad(appId, requestId));

  const inserted = await env.PUSH_DB.prepare(
    `INSERT OR IGNORE INTO push_deliveries
      (app_id, request_id, device_id, registration_id, payload_hash, payload_enc, state, ticket_id, error_code, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)`,
  )
    .bind(appId, requestId, deviceId, device.registration_id, payloadHash, payloadEnc, now, now)
    .run();

  if ((inserted.meta?.changes ?? 0) === 0) {
    const raced = await env.PUSH_DB.prepare(
      "SELECT state, payload_hash FROM push_deliveries WHERE app_id = ? AND request_id = ?",
    )
      .bind(appId, requestId)
      .first<{ state: string; payload_hash: string }>();
    if (raced && raced.payload_hash !== payloadHash) {
      return jsonResponse({ error: "idempotency_conflict" }, 409);
    }
    return jsonResponse(
      { ok: true, id: requestId, state: raced?.state ?? "queued", deduplicated: true },
      200,
    );
  }

  try {
    await env.QUEUE.send({ type: "send", appId, requestId });
  } catch {
    await env.PUSH_DB.prepare(
      "DELETE FROM push_deliveries WHERE app_id = ? AND request_id = ? AND state = 'queued'",
    )
      .bind(appId, requestId)
      .run();
    return jsonResponse({ error: "queue_unavailable" }, 503);
  }

  return jsonResponse({ ok: true, id: requestId, state: "queued", deduplicated: false }, 202);
}

async function handleStatus(body: Record<string, unknown>, env: Env): Promise<Response> {
  const appId = validateUuid(body.appId);
  if (!appId) {
    return jsonResponse({ error: "invalid_input" }, 400);
  }

  const deviceRow = await env.PUSH_DB.prepare(
    "SELECT COUNT(*) AS count FROM push_devices WHERE app_id = ?",
  )
    .bind(appId)
    .first<{ count: number }>();

  const recentRows = await env.PUSH_DB.prepare(
    `SELECT state, created_at, request_id
     FROM push_deliveries
     WHERE app_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  )
    .bind(appId, RECENT_STATUS_LIMIT)
    .all<{ state: string; created_at: number; request_id: string }>();

  const payload: StatusResponse = {
    providers: await providersFor(env, appId),
    enabled: await allowsSending(env, appId),
    devices: Number(deviceRow?.count ?? 0),
    recent: (recentRows.results ?? []).map((row) => ({
      state: row.state,
      created: Number(row.created_at),
      id: row.request_id,
    })),
  };

  return jsonResponse(payload, 200);
}

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (
    path !== "/register" &&
    path !== "/unregister" &&
    path !== "/send-user" &&
    path !== "/send" &&
    path !== "/receipt" &&
    path !== "/settings" &&
    path !== "/status"
  ) {
    return jsonResponse({ error: "not_found" }, 404);
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  }

  const parsed = await readJsonObject(request);
  if (!parsed.ok) {
    return jsonResponse({ error: parsed.error }, parsed.status);
  }

  switch (path) {
    case "/receipt": {
      const appId = validateUuid(parsed.data.appId);
      const requestId = validateUuid(parsed.data.requestId);
      if (!appId || !requestId) return jsonResponse({ error: "invalid_input" }, 400);
      const row = await env.PUSH_DB.prepare(
        "SELECT state FROM push_deliveries WHERE app_id=? AND request_id=?",
      )
        .bind(appId, requestId)
        .first<{ state: string }>();
      return row ? jsonResponse({ state: row.state }) : jsonResponse({ error: "missing" }, 404);
    }
    case "/settings":
      return settings(env, parsed.data);
    case "/register":
      return handleRegister(parsed.data, env);
    case "/unregister":
      return handleUnregister(parsed.data, env);
    case "/send-user":
      return sendUser(parsed.data, env);
    case "/send":
      return handleSend(parsed.data, env);
    case "/status":
      return handleStatus(parsed.data, env);
  }
}

function parseQueueJob(raw: unknown): QueueJob | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const job = raw as Record<string, unknown>;
  const appId = validateUuid(job.appId);
  const requestId = validateUuid(job.requestId);
  if (!appId || !requestId) {
    return null;
  }
  if (job.type === "send") {
    return { type: "send", appId, requestId };
  }
  if (
    job.type === "receipt" &&
    typeof job.ticketId === "string" &&
    job.ticketId.length > 0 &&
    job.ticketId.length <= 128
  ) {
    return { type: "receipt", appId, requestId, ticketId: job.ticketId };
  }
  return null;
}

async function invalidateExactRegistration(
  db: D1Database,
  appId: string,
  deviceId: string,
  registrationId: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM push_devices WHERE app_id = ? AND device_id = ? AND registration_id = ?")
    .bind(appId, deviceId, registrationId)
    .run();
}

async function finalizeSend(
  db: D1Database,
  appId: string,
  requestId: string,
  state: string,
  ticketId: string | null,
  errorCode: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE push_deliveries
       SET state = ?, ticket_id = ?, error_code = ?, payload_enc = NULL, updated_at = ?
       WHERE app_id = ? AND request_id = ?`,
    )
    .bind(state, ticketId, errorCode, Date.now(), appId, requestId)
    .run();
}

async function processSendJob(
  job: { type: "send"; appId: string; requestId: string },
  message: Message<QueueJob>,
  env: Env,
): Promise<void> {
  if (!(await allowsSending(env, job.appId))) {
    await env.PUSH_DB.prepare(
      `UPDATE push_deliveries
       SET state = 'disabled', payload_enc = NULL, updated_at = ?
       WHERE app_id = ? AND request_id = ? AND state = 'queued'`,
    )
      .bind(Date.now(), job.appId, job.requestId)
      .run();
    message.ack();
    return;
  }

  // Atomic state claim prevents duplicate sends on queue redelivery or after ambiguous failures.
  const claim = await env.PUSH_DB.prepare(
    `UPDATE push_deliveries
     SET state = 'sending', updated_at = ?
     WHERE app_id = ? AND request_id = ? AND state = 'queued'`,
  )
    .bind(Date.now(), job.appId, job.requestId)
    .run();

  if ((claim.meta?.changes ?? 0) === 0) {
    message.ack();
    return;
  }

  const delivery = await env.PUSH_DB.prepare(
    `SELECT device_id, registration_id, payload_enc
     FROM push_deliveries
     WHERE app_id = ? AND request_id = ?`,
  )
    .bind(job.appId, job.requestId)
    .first<{ device_id: string; registration_id: string; payload_enc: string | null }>();

  if (!delivery || !delivery.payload_enc) {
    await finalizeSend(env.PUSH_DB, job.appId, job.requestId, "failed", null, "missing_payload");
    message.ack();
    return;
  }

  const device = await env.PUSH_DB.prepare(
    `SELECT token_enc
     FROM push_devices
     WHERE app_id = ? AND device_id = ? AND registration_id = ?`,
  )
    .bind(job.appId, delivery.device_id, delivery.registration_id)
    .first<{ token_enc: string }>();

  if (!device) {
    await finalizeSend(
      env.PUSH_DB,
      job.appId,
      job.requestId,
      "skipped",
      null,
      "registration_changed",
    );
    message.ack();
    return;
  }

  let token: string;
  let title: string;
  let body: string;
  let data: MessageData | undefined;
  try {
    const key = await importPushKey(env.PUSH_KEY);
    token = await decryptString(key, device.token_enc, tokenAad(job.appId, delivery.device_id));
    const decryptedPayload = await decryptString(
      key,
      delivery.payload_enc,
      messageAad(job.appId, job.requestId),
    );
    const parsed = JSON.parse(decryptedPayload) as {
      title?: unknown;
      body?: unknown;
      data?: MessageData;
    };
    if (
      (!isValidExpoPushToken(token) && !token.startsWith("apns:") && !token.startsWith("fcm:")) ||
      typeof parsed.title !== "string" ||
      typeof parsed.body !== "string"
    ) {
      throw new Error("invalid_decrypted_record");
    }
    title = parsed.title;
    body = parsed.body;
    data = parsed.data;
  } catch (err) {
    const code = err instanceof PushConfigError ? err.code : "decrypt_failed";
    await finalizeSend(env.PUSH_DB, job.appId, job.requestId, "failed", null, code);
    message.ack();
    return;
  }

  if (token.startsWith("apns:") || token.startsWith("fcm:")) {
    const state = await sendNative(
      projectCredentials(env, job.appId, token.startsWith("apns:") ? "apns" : "fcm"),
      job.appId,
      token,
      { title, body },
      data,
    );
    if (state === "device_not_registered")
      await invalidateExactRegistration(
        env.PUSH_DB,
        job.appId,
        delivery.device_id,
        delivery.registration_id,
      );
    await finalizeSend(
      env.PUSH_DB,
      job.appId,
      job.requestId,
      state,
      null,
      state === "accepted" ? null : state,
    );
    message.ack();
    return;
  }
  if (!expoAllowed(env, job.appId)) {
    await finalizeSend(
      env.PUSH_DB,
      job.appId,
      job.requestId,
      "disabled",
      null,
      "provider_disabled",
    );
    message.ack();
    return;
  }
  const accessTokenResult = resolveExpoAccessToken(env.EXPO_ACCESS_TOKENS, job.appId);
  if (!accessTokenResult.ok) {
    await finalizeSend(
      env.PUSH_DB,
      job.appId,
      job.requestId,
      "failed",
      null,
      accessTokenResult.code,
    );
    message.ack();
    return;
  }

  const result = await sendExpoPush({
    token,
    title,
    body,
    data,
    accessToken: accessTokenResult.token,
  });

  switch (result.kind) {
    case "ok": {
      await finalizeSend(env.PUSH_DB, job.appId, job.requestId, "sent", result.ticketId, null);
      try {
        await env.QUEUE.send(
          {
            type: "receipt",
            appId: job.appId,
            requestId: job.requestId,
            ticketId: result.ticketId,
          },
          { delaySeconds: RECEIPT_DELAY_SECONDS },
        );
      } catch {
        await env.PUSH_DB.prepare(
          "UPDATE push_deliveries SET state='receipt_failed',error_code = ?, updated_at = ? WHERE app_id = ? AND request_id = ?",
        )
          .bind("receipt_enqueue_failed", Date.now(), job.appId, job.requestId)
          .run();
      }
      message.ack();
      return;
    }
    case "ticket_error": {
      if (result.errorCode === "DeviceNotRegistered") {
        await invalidateExactRegistration(
          env.PUSH_DB,
          job.appId,
          delivery.device_id,
          delivery.registration_id,
        );
        await finalizeSend(
          env.PUSH_DB,
          job.appId,
          job.requestId,
          "device_not_registered",
          null,
          "DeviceNotRegistered",
        );
      } else {
        await finalizeSend(env.PUSH_DB, job.appId, job.requestId, "failed", null, result.errorCode);
      }
      message.ack();
      return;
    }
    case "rejected": {
      await finalizeSend(env.PUSH_DB, job.appId, job.requestId, "failed", null, result.errorCode);
      message.ack();
      return;
    }
    case "ambiguous": {
      // Never retry ambiguous send failures to avoid duplicate user notifications.
      await finalizeSend(
        env.PUSH_DB,
        job.appId,
        job.requestId,
        "send_ambiguous",
        null,
        result.reason,
      );
      message.ack();
      return;
    }
  }
}

async function processReceiptJob(
  job: { type: "receipt"; appId: string; requestId: string; ticketId: string },
  message: Message<QueueJob>,
  env: Env,
): Promise<void> {
  if (!isEnabled(env) || !expoAllowed(env, job.appId)) {
    message.ack();
    return;
  }

  const delivery = await env.PUSH_DB.prepare(
    `SELECT device_id, registration_id, state, ticket_id
     FROM push_deliveries
     WHERE app_id = ? AND request_id = ?`,
  )
    .bind(job.appId, job.requestId)
    .first<{
      device_id: string;
      registration_id: string;
      state: string;
      ticket_id: string | null;
    }>();

  if (!delivery || delivery.state !== "sent" || delivery.ticket_id !== job.ticketId) {
    message.ack();
    return;
  }

  const accessTokenResult = resolveExpoAccessToken(env.EXPO_ACCESS_TOKENS, job.appId);
  if (!accessTokenResult.ok) {
    await env.PUSH_DB.prepare(
      `UPDATE push_deliveries
       SET state = 'receipt_failed', error_code = ?, updated_at = ?
       WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
    )
      .bind(accessTokenResult.code, Date.now(), job.appId, job.requestId)
      .run();
    message.ack();
    return;
  }

  const result = await fetchExpoReceipt({
    ticketId: job.ticketId,
    accessToken: accessTokenResult.token,
  });

  switch (result.kind) {
    case "ok": {
      await env.PUSH_DB.prepare(
        `UPDATE push_deliveries
         SET state = 'accepted', error_code = NULL, updated_at = ?
         WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
      )
        .bind(Date.now(), job.appId, job.requestId)
        .run();
      message.ack();
      return;
    }
    case "receipt_error": {
      if (result.errorCode === "DeviceNotRegistered") {
        await invalidateExactRegistration(
          env.PUSH_DB,
          job.appId,
          delivery.device_id,
          delivery.registration_id,
        );
        await env.PUSH_DB.prepare(
          `UPDATE push_deliveries
           SET state = 'device_not_registered', error_code = 'DeviceNotRegistered', updated_at = ?
           WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
        )
          .bind(Date.now(), job.appId, job.requestId)
          .run();
      } else {
        await env.PUSH_DB.prepare(
          `UPDATE push_deliveries
           SET state = 'receipt_error', error_code = ?, updated_at = ?
           WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
        )
          .bind(result.errorCode, Date.now(), job.appId, job.requestId)
          .run();
      }
      message.ack();
      return;
    }
    case "missing": {
      if (message.attempts < 2) {
        message.retry({ delaySeconds: RECEIPT_DELAY_SECONDS });
      } else {
        await env.PUSH_DB.prepare(
          `UPDATE push_deliveries
           SET state = 'receipt_missing', error_code = 'receipt_missing', updated_at = ?
           WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
        )
          .bind(Date.now(), job.appId, job.requestId)
          .run();
        message.ack();
      }
      return;
    }
    case "transient_error": {
      // Receipt lookup is read-only, so bounded retries are safe.
      if (message.attempts < 3) {
        message.retry({ delaySeconds: 300 * message.attempts });
      } else {
        await env.PUSH_DB.prepare(
          `UPDATE push_deliveries
           SET state = 'receipt_failed', error_code = ?, updated_at = ?
           WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
        )
          .bind(result.reason, Date.now(), job.appId, job.requestId)
          .run();
        message.ack();
      }
      return;
    }
    case "permanent_error": {
      await env.PUSH_DB.prepare(
        `UPDATE push_deliveries
         SET state = 'receipt_failed', error_code = ?, updated_at = ?
         WHERE app_id = ? AND request_id = ? AND state = 'sent'`,
      )
        .bind(result.reason, Date.now(), job.appId, job.requestId)
        .run();
      message.ack();
      return;
    }
  }
}

export async function handleQueue(batch: MessageBatch<QueueJob>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const job = parseQueueJob(message.body);
    if (!job) {
      message.ack();
      continue;
    }
    if (job.type === "send") {
      await processSendJob(job, message, env);
    } else {
      await processReceiptJob(job, message, env);
    }
  }
}

const worker: ExportedHandler<Env, QueueJob> = {
  fetch(request, env) {
    return handleFetch(request, env);
  },
  async scheduled(_event, env) {
    const now = Date.now();
    await env.PUSH_DB.batch([
      env.PUSH_DB.prepare("DELETE FROM push_rate_limits WHERE window_start<?").bind(now - 3600000),
      env.PUSH_DB.prepare("DELETE FROM push_deliveries WHERE created_at<?").bind(
        now - 30 * 86400000,
      ),
      env.PUSH_DB.prepare(
        "UPDATE push_deliveries SET state='unknown',payload_enc=NULL WHERE state IN ('sending','queued') AND created_at<?",
      ).bind(now - 86400000),
    ]);
  },
  queue(batch, env) {
    return handleQueue(batch, env);
  },
};

export default worker;
