const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const AES_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_MIN_CIPHERTEXT_BYTES = 16;
const CIPHER_VERSION = "v1";

export class PushConfigError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "PushConfigError";
    this.code = code;
  }
}

function utf8ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(value);
  const out = new Uint8Array(encoded.byteLength);
  out.set(encoded);
  return out;
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> | null {
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded)) {
    return null;
  }
  try {
    const binary = atob(encoded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function tokenAad(appId: string, deviceId: string): string {
  return `push:${CIPHER_VERSION}:token:${appId}:${deviceId}`;
}

export function messageAad(appId: string, requestId: string): string {
  return `push:${CIPHER_VERSION}:message:${appId}:${requestId}`;
}

export async function importPushKey(rawBase64: string | undefined): Promise<CryptoKey> {
  if (typeof rawBase64 !== "string") {
    throw new PushConfigError("invalid_push_key");
  }
  const keyBytes = base64ToBytes(rawBase64);
  if (!keyBytes || keyBytes.byteLength !== AES_KEY_BYTES) {
    throw new PushConfigError("invalid_push_key");
  }
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptString(
  key: CryptoKey,
  plaintext: string,
  aad: string,
): Promise<string> {
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: utf8ToBytes(aad),
    },
    key,
    utf8ToBytes(plaintext),
  );
  return `${CIPHER_VERSION}.${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(encrypted))}`;
}

export async function decryptString(key: CryptoKey, encoded: string, aad: string): Promise<string> {
  const parts = encoded.split(".");
  if (parts.length !== 3 || parts[0] !== CIPHER_VERSION) {
    throw new Error("invalid_ciphertext");
  }
  const iv = base64ToBytes(parts[1]);
  const ciphertext = base64ToBytes(parts[2]);
  if (
    !iv ||
    iv.byteLength !== AES_GCM_IV_BYTES ||
    !ciphertext ||
    ciphertext.byteLength < AES_GCM_MIN_CIPHERTEXT_BYTES
  ) {
    throw new Error("invalid_ciphertext");
  }
  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: utf8ToBytes(aad),
    },
    key,
    ciphertext,
  );
  return new TextDecoder().decode(decrypted);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8ToBytes(value));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}
