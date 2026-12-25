import type { MessageData } from "./data";

export const EXPO_SEND_URL = "https://exp.host/--/api/v2/push/send";
export const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
export const RECEIPT_DELAY_SECONDS = 15 * 60;

const EXPO_TOKEN_PATTERN = /^(?:ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9._~+/=-]{1,256}\]$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{1,48}$/;
const HEADER_CONTROL_PATTERN = /[\r\n\0-\x1f\x7f]/;
const MAX_EXPO_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_EXPO_TIMEOUT_MS = 15_000;

export type ExpoSendResult =
  | { kind: "ok"; ticketId: string }
  | { kind: "ticket_error"; errorCode: string }
  | { kind: "rejected"; status: number; errorCode: string }
  | { kind: "ambiguous"; reason: string };

export type ExpoReceiptResult =
  | { kind: "ok" }
  | { kind: "receipt_error"; errorCode: string }
  | { kind: "missing" }
  | { kind: "transient_error"; reason: string }
  | { kind: "permanent_error"; reason: string };

export type AccessTokenLookup =
  | { ok: true; token?: string }
  | { ok: false; code: "invalid_expo_tokens_config" };

export function isValidExpoPushToken(value: string): boolean {
  return EXPO_TOKEN_PATTERN.test(value);
}

export function sanitizeExpoErrorCode(value: unknown): string | null {
  if (typeof value === "string" && SAFE_ERROR_CODE_PATTERN.test(value)) {
    return value;
  }
  return null;
}

export function resolveExpoAccessToken(
  rawJson: string | undefined,
  appId: string,
): AccessTokenLookup {
  if (rawJson === undefined || rawJson.trim() === "") {
    return { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, code: "invalid_expo_tokens_config" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_expo_tokens_config" };
  }

  const record = parsed as Record<string, unknown>;
  const normalizedAppId = appId.toLowerCase();
  let matched: unknown = record[normalizedAppId];
  if (matched === undefined) {
    for (const [key, val] of Object.entries(record)) {
      if (key.toLowerCase() === normalizedAppId) {
        matched = val;
        break;
      }
    }
  }
  if (matched === undefined) {
    return { ok: true };
  }
  if (
    typeof matched !== "string" ||
    matched.length === 0 ||
    matched.length > 512 ||
    HEADER_CONTROL_PATTERN.test(matched)
  ) {
    return { ok: false, code: "invalid_expo_tokens_config" };
  }
  return { ok: true, token: matched };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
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
  return new TextDecoder().decode(merged);
}

function buildExpoHeaders(accessToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Accept-Encoding": "gzip, deflate",
    "Content-Type": "application/json",
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  return headers;
}

function extractTopLevelErrorCode(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const errors = (parsed as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) {
    return null;
  }
  const first = errors[0];
  if (first && typeof first === "object" && !Array.isArray(first)) {
    return sanitizeExpoErrorCode((first as { code?: unknown }).code);
  }
  return null;
}

export async function sendExpoPush(input: {
  token: string;
  title: string;
  body: string;
  data?: MessageData;
  accessToken?: string;
  timeoutMs?: number;
}): Promise<ExpoSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_EXPO_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(EXPO_SEND_URL, {
      method: "POST",
      headers: buildExpoHeaders(input.accessToken),
      body: JSON.stringify({
        to: input.token,
        title: input.title,
        body: input.body,
        data: input.data,
      }),
      signal: controller.signal,
    });
  } catch {
    return { kind: "ambiguous", reason: "network_error" };
  } finally {
    clearTimeout(timer);
  }

  if (response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "ambiguous", reason: `http_${response.status}` };
  }

  let rawText: string | null;
  try {
    rawText = await readBoundedText(response, MAX_EXPO_RESPONSE_BYTES);
  } catch {
    return { kind: "ambiguous", reason: "response_read_error" };
  }

  let parsed: unknown = null;
  if (rawText !== null && rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errorCode = extractTopLevelErrorCode(parsed) ?? `http_${response.status}`;
    return { kind: "rejected", status: response.status, errorCode };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "ambiguous", reason: "invalid_response" };
  }

  const data = (parsed as { data?: unknown }).data;
  const ticket = Array.isArray(data) ? (data.length === 1 ? data[0] : null) : data;

  if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) {
    return { kind: "ambiguous", reason: "invalid_ticket" };
  }

  const record = ticket as {
    status?: unknown;
    id?: unknown;
    details?: { error?: unknown };
  };

  if (
    record.status === "ok" &&
    typeof record.id === "string" &&
    record.id.length > 0 &&
    record.id.length <= 128
  ) {
    return { kind: "ok", ticketId: record.id };
  }
  if (record.status === "error") {
    const errorCode = sanitizeExpoErrorCode(record.details?.error) ?? "ticket_error";
    return { kind: "ticket_error", errorCode };
  }
  return { kind: "ambiguous", reason: "invalid_ticket_status" };
}

export async function fetchExpoReceipt(input: {
  ticketId: string;
  accessToken?: string;
  timeoutMs?: number;
}): Promise<ExpoReceiptResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_EXPO_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(EXPO_RECEIPTS_URL, {
      method: "POST",
      headers: buildExpoHeaders(input.accessToken),
      body: JSON.stringify({ ids: [input.ticketId] }),
      signal: controller.signal,
    });
  } catch {
    return { kind: "transient_error", reason: "network_error" };
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "transient_error", reason: `http_${response.status}` };
  }

  let rawText: string | null;
  try {
    rawText = await readBoundedText(response, MAX_EXPO_RESPONSE_BYTES);
  } catch {
    return { kind: "transient_error", reason: "response_read_error" };
  }

  if (!response.ok) {
    return { kind: "permanent_error", reason: `http_${response.status}` };
  }

  if (rawText === null) {
    return { kind: "transient_error", reason: "response_too_large" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { kind: "transient_error", reason: "invalid_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "transient_error", reason: "invalid_response" };
  }

  const data = (parsed as { data?: unknown }).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { kind: "transient_error", reason: "invalid_receipts_map" };
  }

  const receipt = (data as Record<string, unknown>)[input.ticketId];
  if (receipt === undefined) {
    return { kind: "missing" };
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { kind: "transient_error", reason: "invalid_receipt_entry" };
  }

  const record = receipt as {
    status?: unknown;
    details?: { error?: unknown };
  };
  if (record.status === "ok") {
    return { kind: "ok" };
  }
  if (record.status === "error") {
    const errorCode = sanitizeExpoErrorCode(record.details?.error) ?? "receipt_error";
    return { kind: "receipt_error", errorCode };
  }
  return { kind: "transient_error", reason: "invalid_receipt_status" };
}
