import { target, type Env } from "./config.ts";

const events = new Map([
  ["appStoreVersionAppVersionStateUpdated", ["appStoreVersions", "newValue"]],
  ["buildBetaDetailExternalBuildStateUpdated", ["buildBetaDetails", "newExternalBuildState"]],
  ["buildUploadStateUpdated", ["buildUploads", "newState"]],
]);

const maxBytes = 64 * 1024;
async function bodyOf(request: Request) {
  const reader = request.body?.getReader();
  if (!reader || Number(request.headers.get("content-length")) > maxBytes) return null;
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return bytes.subarray(0, length);
    if (length + value.length > maxBytes) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, length);
    length += value.length;
  }
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9-]{1,96}$/.test(id);
}

export async function receive(request: Request, env: Env, onAccepted?: () => void) {
  const { id, project } = target(env);
  const secret = env.APPLE_WEBHOOK_SECRET;
  const reply = (status: number) => new Response(null, { status });
  if (!secret || new URL(request.url).pathname !== "/webhooks/apple/" + id) return reply(404);
  if (request.method !== "POST") return reply(405);
  if (secret.length < 32) return reply(503);
  const signature = request.headers.get("x-apple-signature")?.match(/^hmacsha256=([0-9a-f]{64})$/i);
  if (!signature) return reply(401);
  const raw = await bodyOf(request);
  if (!raw) return reply(413);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = Uint8Array.from(signature[1].match(/../g)!, (pair) => parseInt(pair, 16));
  if (!(await crypto.subtle.verify("HMAC", key, mac, raw))) return reply(401);

  // Most Apple events identify only a resource. Bind one distinct secret per app.
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)).data;
  } catch {
    return reply(400);
  }
  if (!data || typeof data.type !== "string") return reply(400);
  const app = data.relationships?.app?.data;
  if (app !== undefined && (app?.type !== "apps" || app?.id !== id)) return reply(403);
  const event = events.get(data.type);
  if (!event) return reply(204);
  const instance = data.relationships?.instance?.data;
  const state = data.attributes?.[event[1]];
  const timestamp = data.attributes?.timestamp;
  const at = timestamp === undefined ? null : Date.parse(timestamp);
  if (
    data.version !== 1 ||
    !validId(data.id) ||
    instance?.type !== event[0] ||
    !validId(instance.id) ||
    typeof state !== "string" ||
    !/^[A-Z_]{1,60}$/.test(state) ||
    (at !== null && (typeof timestamp !== "string" || !Number.isFinite(at)))
  )
    return reply(400);
  try {
    const result = await env.RELEASE_DB.prepare(
      "INSERT INTO apple_webhook_event (project_id,app_id,event_id,event_type,resource_id,state,occurred_at,received_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(project_id,app_id,event_id) DO NOTHING",
    )
      .bind(project, id, data.id, data.type, instance.id, state, at, Date.now())
      .run();
    if (result.meta.changes === 1) onAccepted?.();
    return reply(204);
  } catch {
    return reply(503);
  }
}

export default {
  fetch(request: Request, env: Env) {
    return receive(request, env);
  },
};
