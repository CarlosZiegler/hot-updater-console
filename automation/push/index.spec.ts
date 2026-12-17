import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptString, importPushKey, messageAad, tokenAad } from "./crypto";
import { EXPO_RECEIPTS_URL, EXPO_SEND_URL, RECEIPT_DELAY_SECONDS } from "./expo";
import worker, {
  type Env,
  type QueueJob,
  type StatusResponse,
  handleFetch,
  handleQueue,
} from "./index";

const APP_A = "11111111-1111-4111-8111-111111111111";
const APP_B = "22222222-2222-4222-8222-222222222222";
const REQ_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REQ_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REQ_3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TOKEN_1 = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]";
const TOKEN_2 = "ExpoPushToken[bbbbbbbbbbbbbbbbbbbbbb]";
// Synthetic test-only 32-byte key (zeros 0..31 encoded as base64, not a real secret).
const TEST_KEY_B64 = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, idx) => idx)));

interface DeviceRow {
  app_id: string;
  device_id: string;
  registration_id: string;
  token_enc: string;
  created_at: number;
  updated_at: number;
}

interface DeliveryRow {
  rowid: number;
  app_id: string;
  request_id: string;
  device_id: string;
  registration_id: string;
  payload_hash: string;
  payload_enc: string | null;
  state: string;
  ticket_id: string | null;
  error_code: string | null;
  created_at: number;
  updated_at: number;
}

class MockD1Database {
  readonly devices = new Map<string, DeviceRow>();
  readonly deliveries = new Map<string, DeliveryRow>();
  readonly rateLimits = new Map<string, number>();
  private nextRowId = 1;

  prepare(query: string): D1PreparedStatement {
    const sql = query.replace(/\s+/g, " ").trim();
    const bindWith = (params: unknown[]) => ({
      bind: (...next: unknown[]) => bindWith(next),
      first: async <T = Record<string, unknown>>() => this.executeFirst<T>(sql, params),
      all: async <T = Record<string, unknown>>() => this.executeAll<T>(sql, params),
      run: async () => this.executeRun(sql, params),
    });
    return bindWith([]) as unknown as D1PreparedStatement;
  }

  async batch(statements: D1PreparedStatement[]) {
    return Promise.all(statements.map((s) => s.run()));
  }
  asD1(): D1Database {
    return this as unknown as D1Database;
  }

  private async executeFirst<T>(sql: string, params: unknown[]): Promise<T | null> {
    if (sql === "SELECT registration_id FROM push_devices WHERE app_id = ? AND device_id = ?") {
      const row = this.devices.get(`${params[0]}|${params[1]}`);
      return (row ? { registration_id: row.registration_id } : null) as T | null;
    }
    if (
      sql ===
      "SELECT token_enc FROM push_devices WHERE app_id = ? AND device_id = ? AND registration_id = ?"
    ) {
      const row = this.devices.get(`${params[0]}|${params[1]}`);
      return (
        row && row.registration_id === params[2] ? { token_enc: row.token_enc } : null
      ) as T | null;
    }
    if (sql === "SELECT COUNT(*) AS count FROM push_devices WHERE app_id = ?") {
      let count = 0;
      for (const row of this.devices.values()) {
        if (row.app_id === params[0]) count += 1;
      }
      return { count } as T;
    }
    if (
      sql === "SELECT state, payload_hash FROM push_deliveries WHERE app_id = ? AND request_id = ?"
    ) {
      const row = this.deliveries.get(`${params[0]}|${params[1]}`);
      return (row ? { state: row.state, payload_hash: row.payload_hash } : null) as T | null;
    }
    if (
      sql ===
      "SELECT device_id, registration_id, payload_enc FROM push_deliveries WHERE app_id = ? AND request_id = ?"
    ) {
      const row = this.deliveries.get(`${params[0]}|${params[1]}`);
      return (
        row
          ? {
              device_id: row.device_id,
              registration_id: row.registration_id,
              payload_enc: row.payload_enc,
            }
          : null
      ) as T | null;
    }
    if (
      sql ===
      "SELECT device_id, registration_id, state, ticket_id FROM push_deliveries WHERE app_id = ? AND request_id = ?"
    ) {
      const row = this.deliveries.get(`${params[0]}|${params[1]}`);
      return (
        row
          ? {
              device_id: row.device_id,
              registration_id: row.registration_id,
              state: row.state,
              ticket_id: row.ticket_id,
            }
          : null
      ) as T | null;
    }
    throw new Error(`Unhandled first() SQL: ${sql}`);
  }

  private async executeAll<T>(sql: string, params: unknown[]): Promise<D1Result<T>> {
    if (
      sql ===
      "SELECT state, created_at, request_id FROM push_deliveries WHERE app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
    ) {
      const limit = Number(params[1]);
      const rows = Array.from(this.deliveries.values())
        .filter((row) => row.app_id === params[0])
        .sort((a, b) => b.created_at - a.created_at || b.rowid - a.rowid)
        .slice(0, limit)
        .map((row) => ({
          state: row.state,
          created_at: row.created_at,
          request_id: row.request_id,
        }));
      return {
        results: rows as T[],
        success: true,
        meta: { changes: 0 },
      } as unknown as D1Result<T>;
    }
    throw new Error(`Unhandled all() SQL: ${sql}`);
  }

  private async executeRun(
    sql: string,
    params: unknown[],
  ): Promise<D1Result<Record<string, unknown>>> {
    let changes = 0;

    if (sql.startsWith("DELETE FROM push_devices WHERE app_id=? AND token_hash=?")) {
      changes = 0;
    } else if (sql.startsWith("INSERT INTO push_rate_limits")) {
      const key = `${params[0]}|${params[1]}|${params[2]}`;
      const limit = Number(params[3]);
      const current = this.rateLimits.get(key) ?? 0;
      if (current < limit) {
        this.rateLimits.set(key, current + 1);
        changes = 1;
      }
    } else if (sql.startsWith("INSERT INTO push_devices")) {
      const key = `${params[0]}|${params[1]}`;
      const existing = this.devices.get(key);
      this.devices.set(key, {
        app_id: String(params[0]),
        device_id: String(params[1]),
        registration_id: String(params[2]),
        token_enc: String(params[3]),
        created_at: existing ? existing.created_at : Number(params[4]),
        updated_at: Number(params[5]),
      });
      changes = 1;
    } else if (
      sql === "DELETE FROM push_devices WHERE app_id = ? AND device_id = ? AND registration_id = ?"
    ) {
      const key = `${params[0]}|${params[1]}`;
      const existing = this.devices.get(key);
      if (existing && existing.registration_id === params[2]) {
        this.devices.delete(key);
        changes = 1;
      }
    } else if (sql === "DELETE FROM push_devices WHERE app_id = ? AND device_id = ?") {
      if (this.devices.delete(`${params[0]}|${params[1]}`)) {
        changes = 1;
      }
    } else if (sql.startsWith("INSERT OR IGNORE INTO push_deliveries")) {
      const key = `${params[0]}|${params[1]}`;
      if (!this.deliveries.has(key)) {
        this.deliveries.set(key, {
          rowid: this.nextRowId++,
          app_id: String(params[0]),
          request_id: String(params[1]),
          device_id: String(params[2]),
          registration_id: String(params[3]),
          payload_hash: String(params[4]),
          payload_enc: String(params[5]),
          state: "queued",
          ticket_id: null,
          error_code: null,
          created_at: Number(params[6]),
          updated_at: Number(params[7]),
        });
        changes = 1;
      }
    } else if (
      sql === "DELETE FROM push_deliveries WHERE app_id = ? AND request_id = ? AND state = 'queued'"
    ) {
      const key = `${params[0]}|${params[1]}`;
      const existing = this.deliveries.get(key);
      if (existing && existing.state === "queued") {
        this.deliveries.delete(key);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'disabled', payload_enc = NULL, updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'queued'"
    ) {
      const row = this.deliveries.get(`${params[1]}|${params[2]}`);
      if (row && row.state === "queued") {
        row.state = "disabled";
        row.payload_enc = null;
        row.updated_at = Number(params[0]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'sending', updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'queued'"
    ) {
      const row = this.deliveries.get(`${params[1]}|${params[2]}`);
      if (row && row.state === "queued") {
        row.state = "sending";
        row.updated_at = Number(params[0]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = ?, ticket_id = ?, error_code = ?, payload_enc = NULL, updated_at = ? WHERE app_id = ? AND request_id = ?"
    ) {
      const row = this.deliveries.get(`${params[4]}|${params[5]}`);
      if (row) {
        row.state = String(params[0]);
        row.ticket_id = params[1] === null ? null : String(params[1]);
        row.error_code = params[2] === null ? null : String(params[2]);
        row.payload_enc = null;
        row.updated_at = Number(params[3]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET error_code = ?, updated_at = ? WHERE app_id = ? AND request_id = ?"
    ) {
      const row = this.deliveries.get(`${params[2]}|${params[3]}`);
      if (row) {
        row.error_code = params[0] === null ? null : String(params[0]);
        row.updated_at = Number(params[1]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'accepted', error_code = NULL, updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'sent'"
    ) {
      const row = this.deliveries.get(`${params[1]}|${params[2]}`);
      if (row && row.state === "sent") {
        row.state = "accepted";
        row.error_code = null;
        row.updated_at = Number(params[0]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'device_not_registered', error_code = 'DeviceNotRegistered', updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'sent'"
    ) {
      const row = this.deliveries.get(`${params[1]}|${params[2]}`);
      if (row && row.state === "sent") {
        row.state = "device_not_registered";
        row.error_code = "DeviceNotRegistered";
        row.updated_at = Number(params[0]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'receipt_error', error_code = ?, updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'sent'"
    ) {
      const row = this.deliveries.get(`${params[2]}|${params[3]}`);
      if (row && row.state === "sent") {
        row.state = "receipt_error";
        row.error_code = String(params[0]);
        row.updated_at = Number(params[1]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'receipt_missing', error_code = 'receipt_missing', updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'sent'"
    ) {
      const row = this.deliveries.get(`${params[1]}|${params[2]}`);
      if (row && row.state === "sent") {
        row.state = "receipt_missing";
        row.error_code = "receipt_missing";
        row.updated_at = Number(params[0]);
        changes = 1;
      }
    } else if (
      sql ===
      "UPDATE push_deliveries SET state = 'receipt_failed', error_code = ?, updated_at = ? WHERE app_id = ? AND request_id = ? AND state = 'sent'"
    ) {
      const row = this.deliveries.get(`${params[2]}|${params[3]}`);
      if (row && row.state === "sent") {
        row.state = "receipt_failed";
        row.error_code = String(params[0]);
        row.updated_at = Number(params[1]);
        changes = 1;
      }
    } else {
      throw new Error(`Unhandled run() SQL: ${sql}`);
    }

    return {
      results: [],
      success: true,
      meta: { changes },
    } as unknown as D1Result<Record<string, unknown>>;
  }
}

interface QueuedEntry {
  body: QueueJob;
  options?: QueueSendOptions;
}

class MockQueue {
  readonly sent: QueuedEntry[] = [];

  async send(body: QueueJob, options?: QueueSendOptions): Promise<void> {
    this.sent.push({ body, options });
  }

  asQueue(): Queue<QueueJob> {
    return this as unknown as Queue<QueueJob>;
  }
}

function makeRequest(path: string, body?: unknown, method = "POST"): Request {
  const init: RequestInit = { method };
  if (method !== "GET" && method !== "HEAD" && body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://push.internal${path}`, init) as unknown as Request;
}

function makeBatch(job: QueueJob, attempts = 1) {
  const ack = vi.fn();
  const retry = vi.fn();
  const batch = {
    queue: "push-jobs",
    messages: [
      {
        id: "msg-1",
        timestamp: new Date(),
        body: job,
        attempts,
        ack,
        retry,
      },
    ],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<QueueJob>;
  return { batch, ack, retry };
}

function createTestEnv(overrides: Partial<Env> = {}) {
  const db = new MockD1Database();
  const queue = new MockQueue();
  const env: Env = {
    PUSH_DB: db.asD1(),
    QUEUE: queue.asQueue(),
    PUSH_KEY: TEST_KEY_B64,
    PUSH_ENABLED: "1",
    PUSH_PROJECT_CONTROLS: "0",
    EXPO_PUSH_APPS: [APP_A, APP_B].join(","),
    EXPO_ACCESS_TOKENS: JSON.stringify({ [APP_A]: "expo-access-token-a" }),
    ...overrides,
  };
  return { db, queue, env };
}

describe("push-worker", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exports default Cloudflare Worker fetch and queue handlers", () => {
    expect(typeof worker.fetch).toBe("function");
    expect(typeof worker.queue).toBe("function");
  });

  it("fails closed when PUSH_ENABLED is not '1' while keeping /status observable", async () => {
    const { env, queue } = createTestEnv({ PUSH_ENABLED: "0" });

    const regRes = await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      env,
    );
    expect(regRes.status).toBe(503);

    const sendRes = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "Hello",
        body: "World",
      }),
      env,
    );
    expect(sendRes.status).toBe(503);
    expect(queue.sent).toHaveLength(0);

    const statusRes = await handleFetch(makeRequest("/status", { appId: APP_A }), env);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      enabled: false,
      devices: 0,
      recent: [],
      providers: { apns: "missing", fcm: "missing", expo: true },
    });
  });

  it("validates HTTP methods, routes, UUIDs, Expo push tokens, and PUSH_KEY", async () => {
    const { env } = createTestEnv();

    expect((await handleFetch(makeRequest("/unknown", {}), env)).status).toBe(404);
    expect((await handleFetch(makeRequest("/status", undefined, "GET"), env)).status).toBe(405);
    expect((await handleFetch(makeRequest("/status", "{bad-json"), env)).status).toBe(400);
    expect((await handleFetch(makeRequest("/status", { appId: "not-a-uuid" }), env)).status).toBe(
      400,
    );
    expect(
      (
        await handleFetch(
          makeRequest("/register", {
            appId: APP_A,
            deviceId: "dev-1",
            token: "InvalidToken[abc]",
          }),
          env,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleFetch(
          makeRequest("/send", {
            appId: APP_A,
            deviceId: "dev-1",
            requestId: "not-a-uuid",
            title: "Hi",
            body: "Body",
          }),
          env,
        )
      ).status,
    ).toBe(400);

    const badKeyEnv = createTestEnv({ PUSH_KEY: btoa("too-short") }).env;
    const badKeyRes = await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      badKeyEnv,
    );
    expect(badKeyRes.status).toBe(503);
    expect(await badKeyRes.text()).not.toContain("too-short");
  });

  it("encrypts tokens and payloads with AES-GCM bound to appId and keeps plaintext out of DB/queue/responses", async () => {
    const { db, queue, env } = createTestEnv();
    const secretTitle = "Private Title";
    const secretBody = "Sensitive Payload Body";

    const regRes = await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      env,
    );
    expect(regRes.status).toBe(200);
    expect(await regRes.text()).not.toContain(TOKEN_1);

    const sendRes = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: secretTitle,
        body: secretBody,
      }),
      env,
    );
    expect(sendRes.status).toBe(202);
    const sendText = await sendRes.text();
    expect(sendText).not.toContain(TOKEN_1);
    expect(sendText).not.toContain(secretTitle);
    expect(sendText).not.toContain(secretBody);

    const deviceRow = db.devices.get(`${APP_A}|dev-1`);
    const deliveryRow = db.deliveries.get(`${APP_A}|${REQ_1}`);
    expect(deviceRow).toBeDefined();
    expect(deliveryRow?.payload_enc).toBeTruthy();

    expect(deviceRow!.token_enc).not.toContain(TOKEN_1);
    expect(deliveryRow!.payload_enc!).not.toContain(secretTitle);
    expect(deliveryRow!.payload_enc!).not.toContain(secretBody);

    // Queue job carries only IDs, never token or message payload.
    expect(queue.sent).toEqual([
      { body: { type: "send", appId: APP_A, requestId: REQ_1 }, options: undefined },
    ]);

    // AES-GCM AAD binds ciphertexts to appId: decrypting with another appId must fail.
    const key = await importPushKey(TEST_KEY_B64);
    expect(await decryptString(key, deviceRow!.token_enc, tokenAad(APP_A, "dev-1"))).toBe(TOKEN_1);
    await expect(
      decryptString(key, deviceRow!.token_enc, tokenAad(APP_B, "dev-1")),
    ).rejects.toThrow();
    await expect(
      decryptString(key, deliveryRow!.payload_enc!, messageAad(APP_B, REQ_1)),
    ).rejects.toThrow();
  });

  it("enforces per-app idempotency and per-app rate limits", async () => {
    const { queue, env } = createTestEnv({ PUSH_RATE_LIMIT_PER_MIN: "2" });

    await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      env,
    );
    await handleFetch(
      makeRequest("/register", {
        appId: APP_B,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_2,
      }),
      env,
    );

    const first = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "T1",
        body: "B1",
      }),
      env,
    );
    expect(first.status).toBe(202);

    // Exact replay is deduplicated without consuming rate quota or enqueuing again.
    const replay = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "T1",
        body: "B1",
      }),
      env,
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ ok: true, id: REQ_1, deduplicated: true });
    expect(queue.sent).toHaveLength(1);

    // Same requestId with different payload conflicts.
    const conflict = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "Different",
        body: "B1",
      }),
      env,
    );
    expect(conflict.status).toBe(409);

    // Second distinct send for APP_A consumes remaining quota (2/2).
    const second = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_2,
        title: "T2",
        body: "B2",
      }),
      env,
    );
    expect(second.status).toBe(202);

    // Third send for APP_A is rate limited.
    const limited = await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_3,
        title: "T3",
        body: "B3",
      }),
      env,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();

    // APP_B has an independent quota and idempotency namespace (even reusing REQ_1).
    const otherApp = await handleFetch(
      makeRequest("/send", {
        appId: APP_B,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "Other",
        body: "Body",
      }),
      env,
    );
    expect(otherApp.status).toBe(202);
  });

  it("sends single-target push to Expo, schedules 15-min receipt check, and updates /status", async () => {
    const { db, queue, env } = createTestEnv();

    await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      env,
    );
    await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "Deploy Ready",
        body: "Build #42 finished",
      }),
      env,
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { status: "ok", id: "ticket-001" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const sendBatch = makeBatch(queue.sent[0].body);
    await handleQueue(sendBatch.batch, env);

    expect(sendBatch.ack).toHaveBeenCalledTimes(1);
    expect(sendBatch.retry).not.toHaveBeenCalled();

    // Verify Expo /send request shape and per-app Authorization header.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [sendUrl, sendInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(sendUrl).toBe(EXPO_SEND_URL);
    expect(sendInit.method).toBe("POST");
    expect((sendInit.headers as Record<string, string>).Authorization).toBe(
      "Bearer expo-access-token-a",
    );
    expect(JSON.parse(String(sendInit.body))).toEqual({
      to: TOKEN_1,
      title: "Deploy Ready",
      body: "Build #42 finished",
    });

    // Encrypted payload is scrubbed after send.
    expect(db.deliveries.get(`${APP_A}|${REQ_1}`)?.payload_enc).toBeNull();

    // Delayed receipt check scheduled for 15 minutes (900 seconds).
    expect(queue.sent).toHaveLength(2);
    expect(queue.sent[1]).toEqual({
      body: {
        type: "receipt",
        appId: APP_A,
        requestId: REQ_1,
        ticketId: "ticket-001",
      },
      options: { delaySeconds: RECEIPT_DELAY_SECONDS },
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { "ticket-001": { status: "ok" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const receiptBatch = makeBatch(queue.sent[1].body);
    await handleQueue(receiptBatch.batch, env);

    expect(receiptBatch.ack).toHaveBeenCalledTimes(1);
    const [receiptUrl, receiptInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(receiptUrl).toBe(EXPO_RECEIPTS_URL);
    expect(JSON.parse(String(receiptInit.body))).toEqual({ ids: ["ticket-001"] });

    const statusRes = await handleFetch(makeRequest("/status", { appId: APP_A }), env);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as StatusResponse;
    expect(statusJson.enabled).toBe(true);
    expect(statusJson.devices).toBe(1);
    expect(statusJson.recent).toHaveLength(1);
    expect(statusJson.recent[0]).toEqual({
      state: "accepted",
      created: expect.any(Number),
      id: REQ_1,
    });
    expect(JSON.stringify(statusJson)).not.toContain(TOKEN_1);
    expect(JSON.stringify(statusJson)).not.toContain("Deploy Ready");
  });

  it("does not retry ambiguous send failures and ignores duplicate queue redeliveries", async () => {
    const { db, queue, env } = createTestEnv();

    await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      env,
    );
    await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "Alert",
        body: "Check status",
      }),
      env,
    );

    fetchMock.mockResolvedValueOnce(new Response("upstream gateway error", { status: 502 }));

    const firstAttempt = makeBatch(queue.sent[0].body, 1);
    await handleQueue(firstAttempt.batch, env);

    expect(firstAttempt.ack).toHaveBeenCalledTimes(1);
    expect(firstAttempt.retry).not.toHaveBeenCalled();
    expect(db.deliveries.get(`${APP_A}|${REQ_1}`)?.state).toBe("send_ambiguous");
    expect(db.deliveries.get(`${APP_A}|${REQ_1}`)?.payload_enc).toBeNull();

    // Even if Cloudflare Queues redelivers the send message, fetch is NOT called again.
    const redelivery = makeBatch(queue.sent[0].body, 2);
    await handleQueue(redelivery.batch, env);

    expect(redelivery.ack).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("invalidates ONLY the exact original registration on DeviceNotRegistered", async () => {
    const { db, queue, env } = createTestEnv();

    // Register original token and queue send.
    await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_1,
      }),
      env,
    );
    await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_1,
        title: "Notice",
        body: "First",
      }),
      env,
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { status: "ok", id: "ticket-stale" } }), { status: 200 }),
    );
    await handleQueue(makeBatch(queue.sent[0].body).batch, env);

    // Before the 15-min receipt runs, the device re-registers with a new token.
    await handleFetch(
      makeRequest("/register", {
        appId: APP_A,
        deviceId: "dev-1",
        provider: "expo",
        token: TOKEN_2,
      }),
      env,
    );

    // Delayed receipt reports DeviceNotRegistered for the OLD registration.
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            "ticket-stale": {
              status: "error",
              message: `${TOKEN_1} is not a registered push notification recipient`,
              details: { error: "DeviceNotRegistered" },
            },
          },
        }),
        { status: 200 },
      ),
    );
    await handleQueue(makeBatch(queue.sent[1].body).batch, env);

    // Newer registration MUST remain intact.
    const currentDevice = db.devices.get(`${APP_A}|dev-1`);
    expect(currentDevice).toBeDefined();
    const key = await importPushKey(TEST_KEY_B64);
    expect(await decryptString(key, currentDevice!.token_enc, tokenAad(APP_A, "dev-1"))).toBe(
      TOKEN_2,
    );

    // Now send against the NEW registration and receive immediate ticket DeviceNotRegistered.
    await handleFetch(
      makeRequest("/send", {
        appId: APP_A,
        deviceId: "dev-1",
        requestId: REQ_2,
        title: "Notice",
        body: "Second",
      }),
      env,
    );
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            status: "error",
            message: `${TOKEN_2} is not a registered push notification recipient`,
            details: { error: "DeviceNotRegistered" },
          },
        }),
        { status: 200 },
      ),
    );
    await handleQueue(makeBatch(queue.sent[2].body).batch, env);

    // Exact matching registration is invalidated, and no token appears in DB error_code.
    expect(db.devices.has(`${APP_A}|dev-1`)).toBe(false);
    expect(db.deliveries.get(`${APP_A}|${REQ_2}`)?.error_code).toBe("DeviceNotRegistered");
  });

  it("supports /unregister and safely retries transient getReceipts failures", async () => {
    const { db, queue, env } = createTestEnv({ EXPO_ACCESS_TOKENS: undefined });

    await handleFetch(
      makeRequest("/register", {
        appId: APP_B,
        deviceId: "dev-9",
        provider: "expo",
        token: TOKEN_2,
      }),
      env,
    );
    await handleFetch(
      makeRequest("/send", {
        appId: APP_B,
        deviceId: "dev-9",
        requestId: REQ_1,
        title: "Ping",
        body: "Check",
      }),
      env,
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { status: "ok", id: "ticket-9" } }), { status: 200 }),
    );
    await handleQueue(makeBatch(queue.sent[0].body).batch, env);

    // Without EXPO_ACCESS_TOKENS entry, no Authorization header is sent.
    const [, sendInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((sendInit.headers as Record<string, string>).Authorization).toBeUndefined();

    // Transient 503 on read-only getReceipts retries cleanly.
    fetchMock.mockResolvedValueOnce(new Response("temporary outage", { status: 503 }));
    const receiptBatch = makeBatch(queue.sent[1].body, 1);
    await handleQueue(receiptBatch.batch, env);
    expect(receiptBatch.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
    expect(receiptBatch.ack).not.toHaveBeenCalled();

    // Unregister removes device cleanly.
    const unreg = await handleFetch(
      makeRequest("/unregister", { appId: APP_B, deviceId: "dev-9" }),
      env,
    );
    expect(unreg.status).toBe(200);
    expect(await unreg.json()).toEqual({ ok: true, removed: true });
    expect(db.devices.has(`${APP_B}|dev-9`)).toBe(false);
  });
});
