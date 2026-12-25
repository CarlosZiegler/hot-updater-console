export type MessageData = Record<string, string>;

const MAX_ENTRIES = 10;
const MAX_BYTES = 1024;

/**
 * Values the app reads when a person opens the notification, such as the screen
 * to show. Undefined means none were sent, null means the input is invalid.
 */
export function validateData(input: unknown): MessageData | undefined | null {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const entries = Object.entries(input);
  if (!entries.length) return undefined;
  if (
    entries.length > MAX_ENTRIES ||
    entries.some(
      ([key, value]) => !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) || typeof value !== "string",
    )
  )
    return null;
  // A fixed order keeps the idempotency hash independent of the caller's.
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  const data = Object.fromEntries(entries) as MessageData;
  return new TextEncoder().encode(JSON.stringify(data)).byteLength > MAX_BYTES ? null : data;
}
