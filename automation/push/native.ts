import type { MessageData } from "./data";

type Apple = {
  teamId: string;
  keyId: string;
  privateKey: string;
  bundleId: string;
  sandbox: boolean;
};
type Google = { projectId: string; clientEmail: string; privateKey: string };
type Config = { apns?: Apple; fcm?: Google };
type Message = { title: string; body: string };
type Outcome = "accepted" | "failed" | "device_not_registered" | "send_ambiguous";
const encoder = new TextEncoder();
const oauth = "https://oauth2.googleapis.com/token";
const cache = new Map<string, { value: string; expires: number }>();
function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}
function encode(data: unknown) {
  return base64Url(encoder.encode(JSON.stringify(data)));
}
async function signingKey(pem: string, apple: boolean) {
  const match = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----$/.exec(
    pem.trim(),
  );
  if (!match) throw new Error("Expected a PKCS8 private key");
  const bytes = Uint8Array.from(atob(match[1].replace(/\s/g, "")), (c) => c.charCodeAt(0));
  const algorithm = apple
    ? { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", bytes, algorithm, false, ["sign"]);
  return { key, algorithm };
}
async function jwt(pem: string, claims: object, keyId?: string) {
  const { key, algorithm } = await signingKey(pem, Boolean(keyId));
  const data =
    encode(keyId ? { alg: "ES256", kid: keyId } : { alg: "RS256", typ: "JWT" }) +
    "." +
    encode(claims);
  const signature = await crypto.subtle.sign(algorithm, key, encoder.encode(data));
  return data + "." + base64Url(new Uint8Array(signature));
}
function credentials(raw: string | undefined, appId: string): Config {
  if (!raw) return {};
  try {
    const c = JSON.parse(raw)[appId] as Config;
    const a = c.apns,
      g = c.fcm;
    return {
      apns:
        a &&
        typeof a.teamId === "string" &&
        typeof a.bundleId === "string" &&
        typeof a.keyId === "string" &&
        typeof a.privateKey === "string" &&
        /^[A-Z0-9]{10}$/.test(a.teamId) &&
        /^[A-Z0-9]{10}$/.test(a.keyId) &&
        /^[A-Za-z0-9.-]+$/.test(a.bundleId) &&
        typeof a.sandbox === "boolean"
          ? a
          : undefined,
      fcm:
        g &&
        typeof g.projectId === "string" &&
        typeof g.privateKey === "string" &&
        /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(g.projectId) &&
        typeof g.clientEmail === "string" &&
        g.clientEmail.endsWith(".gserviceaccount.com")
          ? g
          : undefined,
    };
  } catch {
    return {};
  }
}
export type ProviderState = "missing" | "invalid" | "configured";
export async function nativeState(
  raw: string | undefined,
  appId: string,
  provider: "apns" | "fcm",
): Promise<ProviderState> {
  if (!raw) return "missing";
  try {
    const projects = JSON.parse(raw);
    if (!projects || typeof projects !== "object" || Array.isArray(projects)) return "invalid";
    if (projects[appId]?.[provider] === undefined) return "missing";
    const config = credentials(raw, appId)[provider];
    if (!config) return "invalid";
    await signingKey(config.privateKey, provider === "apns");
    return "configured";
  } catch {
    return "invalid";
  }
}
async function authorize(id: string, config: Apple | Google) {
  const now = Math.floor(Date.now() / 1000);
  const saved = cache.get(id);
  if (saved && saved.expires > now) return saved.value;
  if ("teamId" in config) {
    const value = await jwt(config.privateKey, { iss: config.teamId, iat: now }, config.keyId);
    cache.set(id, { value, expires: now + 2700 });
    return value;
  }
  const assertion = await jwt(config.privateKey, {
    iss: config.clientEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: oauth,
    exp: now + 3600,
    iat: now,
  });
  const r = await fetch(oauth, {
    method: "POST",
    // Workers refuse "error" at this compatibility date. "manual" returns the 3xx,
    // which counts as a failure like any other status that is not a success.
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!r.ok) throw new Error("Provider authorization failed");
  const { access_token, expires_in } = (await r.json()) as {
    access_token: string;
    expires_in: number;
  };
  if (typeof access_token !== "string" || !access_token || !Number.isFinite(expires_in))
    throw new Error("Invalid authorization");
  cache.set(id, { value: access_token, expires: now + Math.min(3300, expires_in - 60) });
  return access_token;
}

export async function sendNative(
  raw: string | undefined,
  appId: string,
  encoded: string,
  message: Message,
  data?: MessageData,
): Promise<Outcome> {
  const apple = encoded.startsWith("apns:");
  const token = encoded.slice(apple ? 5 : 4);
  const provider = apple ? "apns" : "fcm";
  const config = credentials(raw, appId)[provider];
  if (
    !config ||
    !(apple ? /^[0-9a-f]{32,512}$/.test(token) : /^[a-zA-Z0-9:_-]{16,4096}$/.test(token))
  )
    return "failed";
  const id = appId + ":" + provider;
  let auth: string;
  try {
    auth = await authorize(id, config);
  } catch {
    return "failed";
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: "Bearer " + auth,
  };
  let url: string, payload: unknown;
  if ("teamId" in config) {
    url =
      "https://" +
      (config.sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com") +
      "/3/device/" +
      token;
    headers["apns-topic"] = config.bundleId;
    headers["apns-push-type"] = "alert";
    headers["apns-priority"] = "10";
    // expo-notifications reads the data from "body" on both platforms: an object
    // from APNs, JSON text from FCM.
    payload = { aps: { alert: message, sound: "default" }, body: data };
  } else {
    url = "https://fcm.googleapis.com/v1/projects/" + config.projectId + "/messages:send";
    payload = {
      message: {
        token,
        notification: message,
        data: data && { body: JSON.stringify(data) },
      },
    };
  }
  const body = JSON.stringify(payload);
  if (encoder.encode(body).length > 4096) return "failed";
  try {
    const r = await fetch(url, {
      headers,
      method: "POST",
      redirect: "manual",
      body,
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401 || r.status === 403) cache.delete(id);
    if (r.status >= 500) return "send_ambiguous";
    if (apple && r.status === 200) return "accepted";
    const data = (await r.json().catch(() => null)) as {
      name?: unknown;
      reason?: string;
      error?: { details?: { errorCode?: string }[] };
    } | null;
    if (!apple && r.ok) return typeof data?.name === "string" ? "accepted" : "send_ambiguous";
    if (apple && r.status === 410 && data?.reason === "Unregistered")
      return "device_not_registered";
    if (
      !apple &&
      r.status === 404 &&
      data?.error?.details?.some((item) => item.errorCode === "UNREGISTERED")
    )
      return "device_not_registered";
    return "failed";
  } catch {
    return "send_ambiguous";
  }
}
