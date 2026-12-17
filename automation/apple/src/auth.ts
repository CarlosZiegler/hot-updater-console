import type { Env } from "./config.ts";

function encode(value: Uint8Array) {
  return btoa(String.fromCharCode(...value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export async function appleToken(env: Env) {
  const { ASC_PRIVATE_KEY: pem, ASC_KEY_ID: kid, ASC_ISSUER_ID: issuer } = env;
  if (
    !pem ||
    !kid ||
    !/^[A-Z0-9]{10}$/.test(kid) ||
    (issuer !== undefined && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(issuer))
  ) {
    throw new Error("Missing or malformed App Store Connect key settings.");
  }
  const bytes = new TextEncoder();
  const iat = Math.floor(Date.now() / 1000);
  const input = [
    { alg: "ES256", typ: "JWT", kid },
    {
      ...(issuer ? { iss: issuer } : { sub: "user" }),
      iat,
      exp: iat + 300,
      aud: "appstoreconnect-v1",
    },
  ]
    .map((part) => encode(bytes.encode(JSON.stringify(part))))
    .join(".");
  try {
    const data = pem
      .trim()
      .replaceAll("\\n", "\n")
      .match(/^-----BEGIN PRIVATE KEY-----([a-zA-Z0-9+/=\s]+)-----END PRIVATE KEY-----$/);
    if (!data) throw new Error();
    const raw = Uint8Array.from(atob(data[1]), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "pkcs8",
      raw,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      bytes.encode(input),
    );
    return input + "." + encode(new Uint8Array(signature));
  } catch {
    throw new Error("Cannot sign Apple requests with the configured key.");
  }
}
