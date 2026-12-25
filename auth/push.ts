import type { D1Database } from "@cloudflare/workers-types";

export type PushService = { fetch: (input: string, init: RequestInit) => Promise<Response> };
export type PushEnv = {
  AUTH_DB: D1Database;
  PUSH_SERVICE?: PushService;
  GENERIC_PUSH_ONLY?: string;
};
const response = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const denied = () => response({ error: "Access unavailable." }, 403);
const code = (input: unknown) => typeof input === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(input);
const hex = (input: Uint8Array) =>
  Array.from(input, (b) => b.toString(16).padStart(2, "0")).join("");
const hash = async (input: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))));
async function dispatch(service: PushService, route: string, data: Record<string, unknown>) {
  return service.fetch("https://push.internal/" + route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
}
const providerState = (input: unknown) =>
  input === "invalid" || input === "configured" ? input : "missing";
export async function pushStatus(env: PushEnv, appId: string) {
  const key = await env.AUTH_DB.prepare("SELECT created_at FROM managed_push_key WHERE app_id=?")
    .bind(appId)
    .first<number>("created_at");
  const empty = { connected: false, enabled: false, devices: 0, recent: [], key };
  if (!env.PUSH_SERVICE) return empty;
  try {
    const result = await dispatch(env.PUSH_SERVICE, "status", { appId });
    if (!result.ok) return empty;
    const { devices, enabled, recent, providers } = (await result.json()) as {
      providers?: { apns?: unknown; fcm?: unknown; expo?: unknown };
      devices: number;
      enabled: boolean;
      recent: { state: string; id: string; created: number }[];
    };
    if (!Number.isSafeInteger(devices) || !Array.isArray(recent)) return empty;
    return {
      connected: true,
      providers: {
        apns: providerState(providers?.apns),
        fcm: providerState(providers?.fcm),
        expo: providers?.expo === true,
      },
      enabled: enabled === true,
      devices,
      key,
      recent: recent
        .slice(0, 20)
        .filter((row) => code(row.state) && Number.isSafeInteger(row.created) && code(row.id))
        .map(({ state, created, id }) => ({ state, created, id })),
    };
  } catch {
    return empty;
  }
}
export async function managePush(
  env: PushEnv,
  appId: string,
  action: string,
  userId: string,
  device: unknown,
) {
  const db = env.AUTH_DB;
  const now = Date.now();
  if (action === "pushEnable" || action === "pushPause") {
    if (!env.PUSH_SERVICE) return response({}, 503);
    const enabled = action === "pushEnable";
    const result = await dispatch(env.PUSH_SERVICE, "settings", { appId, enabled });
    if (!result.ok) return response({}, 503);
    await db
      .prepare("INSERT INTO managed_activity VALUES (?,?,?,?,?,?)")
      .bind(
        crypto.randomUUID(),
        appId,
        enabled ? "push enabled" : "push paused",
        "completed",
        now,
        userId,
      )
      .run();
    return response({ ok: true });
  }
  if (action === "pushTest") {
    if (!env.PUSH_SERVICE || !code(device)) return response({ error: "Device unavailable." }, 400);
    const r = await dispatch(env.PUSH_SERVICE, "send", {
      appId,
      deviceId: device,
      requestId: crypto.randomUUID(),
      title: "Test notification",
      body: "Your device can receive notifications.",
    });
    return r.ok ? response({ ok: true }) : response({ error: "Test unavailable." }, 409);
  }
  const token = "hu_push_" + hex(crypto.getRandomValues(new Uint8Array(32)));
  const revoke = action === "pushRevoke";
  const mutation = revoke
    ? db.prepare("DELETE FROM managed_push_key WHERE app_id=?").bind(appId)
    : db
        .prepare(
          "INSERT INTO managed_push_key VALUES (?,?,?) ON CONFLICT(app_id) DO UPDATE SET digest=excluded.digest,created_at=excluded.created_at",
        )
        .bind(appId, await hash(token), now);
  await db.batch([
    mutation,
    db
      .prepare("INSERT INTO managed_activity VALUES (?,?,?,?,?,?)")
      .bind(
        crypto.randomUUID(),
        appId,
        revoke ? "push key revoked" : "push key created",
        "completed",
        now,
        userId,
      ),
  ]);
  return response(revoke ? { ok: true } : { token });
}

// Only application servers keep this key. The app ID always comes from its digest.
export async function serverPush(env: PushEnv, request: Request) {
  const header = request.headers.get("authorization") ?? "";
  if (
    request.method !== "POST" ||
    request.headers.has("origin") ||
    !/^Bearer hu_push_[a-f0-9]{64}$/.test(header) ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return denied();
  const appId = await env.AUTH_DB.prepare("SELECT app_id FROM managed_push_key WHERE digest=?")
    .bind(await hash(header.slice(7)))
    .first<string>("app_id");
  if (!appId) return denied();
  if (!env.PUSH_SERVICE) return response({ error: "Push unavailable." }, 503);
  if (Number(request.headers.get("content-length")) > 8192) return response({}, 413);
  const data = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!data || typeof data !== "object" || "appId" in data) return response({}, 400);
  const { action, token } = data;
  const requestId = data.requestId ?? crypto.randomUUID();
  if (action === "receipt" && code(data.requestId)) {
    const receipt = await dispatch(env.PUSH_SERVICE, "receipt", { appId, requestId });
    if (!receipt.ok) return response({ ok: false }, receipt.status);
    const { state } = (await receipt.json()) as { state: string };
    return code(state) ? response({ ok: true, state, requestId }) : response({}, 502);
  }
  const subject = data.userId;
  if (
    subject !== undefined &&
    (typeof subject !== "string" || !/^[a-zA-Z0-9._:-]{1,160}$/.test(subject))
  )
    return response({}, 400);
  const message =
    appId === env.GENERIC_PUSH_ONLY
      ? { title: "Pomina", body: "Open the app to see your update." }
      : { title: data.title, body: data.body, data: data.data };
  if (action === "sendUser" && subject && code(requestId)) {
    const r = await dispatch(env.PUSH_SERVICE, "send-user", {
      appId,
      subject,
      requestId,
      ...message,
    });
    if (!r.ok) return response({ ok: false }, r.status);
    const { deliveries } = (await r.json()) as {
      deliveries: { requestId: string; status: number }[];
    };
    return response(
      {
        ok: true,
        requestId,
        deliveries: deliveries.map(({ requestId, status }) => ({ requestId, status })),
      },
      202,
    );
  }
  const deviceId =
    data.deviceId ??
    data.to ??
    (action === "register" && typeof token === "string"
      ? "hu_" + (await hash(appId + "\0" + token))
      : null);
  if (!code(deviceId)) return response({ ok: false }, 400);
  const input = { appId, deviceId };
  let result: Response;
  if (action === "register" && typeof token === "string") {
    const provider = data.provider;
    if (!["expo", "apns", "fcm"].includes(String(provider)) || typeof provider !== "string")
      return response({}, 400);
    result = await dispatch(env.PUSH_SERVICE, action, { ...input, token, provider, subject });
  } else if (action === "unregister")
    result = await dispatch(env.PUSH_SERVICE, action, { ...input, subject });
  else if (action === "send" && code(requestId))
    result = await dispatch(env.PUSH_SERVICE, action, { ...input, requestId, ...message });
  else return response({}, 400);
  return response(
    result.ok
      ? {
          ok: true,
          ...(action === "register" ? { deviceId } : action === "send" ? { requestId } : {}),
        }
      : { ok: false },
    result.ok ? (action === "send" ? 202 : 200) : result.status >= 400 ? result.status : 502,
  );
}
