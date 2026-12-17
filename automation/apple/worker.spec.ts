import { createHmac, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, ExecutionContext } from "@cloudflare/workers-types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Env } from "./src/config.ts";
import worker from "./src/index.ts";
import poller, { reconcile } from "./src/poller.ts";
import receiver from "./src/receiver.ts";

const secret = "local-synthetic-webhook-secret-only";
const url = "https://example.invalid/webhooks/apple/1234567890";
const upload = {
  data: {
    id: "event-1",
    type: "buildUploadStateUpdated",
    version: 1,
    attributes: { newState: "COMPLETE", notes: "private-note" },
    relationships: { instance: { data: { type: "buildUploads", id: "upload-1" } } },
  },
};
const signed = (body: unknown = upload, path = url, key = secret) => {
  const raw = JSON.stringify(body, null, 2);
  return new Request(path, {
    method: "POST",
    body: raw,
    headers: {
      "x-apple-signature": "hmacsha256=" + createHmac("sha256", key).update(raw).digest("hex"),
    },
  });
};

let sql: DatabaseSync;
let env: Env;
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const mock = vi.fn<typeof fetch>();
const readSummary = () => {
  const row = sql.prepare("SELECT summary FROM apple_release WHERE project_id='sample'").get();
  return row ? JSON.parse(String(row.summary)) : null;
};
const events = () => sql.prepare("SELECT * FROM apple_webhook_event").all();
beforeEach(() => {
  vi.stubGlobal("fetch", mock);
  mock.mockReset();
  sql = new DatabaseSync(":memory:");
  for (const migration of [
    "../../releases/migrations/0001_apple.sql",
    "migrations/0001_events.sql",
  ]) {
    sql.exec(readFileSync(new URL(migration,import.meta.url), "utf8"));
  }
  env = {
    APPLE_APP_ID: "1234567890",
    PROJECT_ID: "sample",
    APP_NAME: "Example App",
    ASC_PRIVATE_KEY: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    ASC_KEY_ID: "LOCALKEY01",
    APPLE_WEBHOOK_SECRET: secret,
    RELEASE_DB: {
      prepare(query: string) {
        return {
          bind(...args: (string | number | null)[]) {
            return { run: () => ({ meta: sql.prepare(query).run(...args) }) };
          },
        };
      },
      batch(items: { run: () => unknown }[]) {
        return items.map((item) => item.run());
      },
    } as unknown as D1Database,
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  sql.close();
});

it("validates the signed raw body, app route and explicit app relationship before storing anything", async () => {
  const send = async (request: Request) => (await receiver.fetch(request, env)).status;
  expect(await send(signed(upload, url, "wrong"))).toBe(401);
  expect(await send(signed(upload, url + "8"))).toBe(404);
  expect(await send(new Request(url, { method: "POST" }))).toBe(401);
  expect(
    await send(
      signed({
        data: { ...upload.data, relationships: { app: { data: { type: "apps", id: "999" } } } },
      }),
    ),
  ).toBe(403);
  expect(await send(signed({ data: { ...upload.data, version: 2 } }))).toBe(400);
  expect(await send(signed({ data: { type: "ping" } }))).toBe(204);
  expect(await send(signed({ data: "x".repeat(65536) }))).toBe(413);
  expect(events()).toHaveLength(0);
  expect(mock).not.toHaveBeenCalled();
});

it("retains a single event and the last confirmed release in a keyless receiver", async () => {
  delete env.ASC_PRIVATE_KEY;
  delete env.ASC_KEY_ID;
  sql.prepare("INSERT INTO apple_release VALUES ('sample',10,'{}')").run();
  const context = { waitUntil: vi.fn() } as unknown as ExecutionContext;
  for (let n = 0; n < 2; n++) expect((await worker.fetch(signed(), env, context)).status).toBe(204);
  expect(events()).toMatchObject([
    {
      project_id: "sample",
      app_id: env.APPLE_APP_ID,
      resource_id: "upload-1",
      state: "COMPLETE",
      reconciled_at: null,
    },
  ]);
  expect(JSON.stringify(events())).not.toContain("private");
  expect(readSummary()).toEqual({});
  expect(context.waitUntil).not.toHaveBeenCalled();
  expect(mock).not.toHaveBeenCalled();
});

it.each([
  ["appStoreVersionAppVersionStateUpdated", "appStoreVersions", "newValue", "READY_FOR_REVIEW"],
  [
    "buildBetaDetailExternalBuildStateUpdated",
    "buildBetaDetails",
    "newExternalBuildState",
    "BETA_APPROVED",
  ],
])(
  "projects %s as an event without inventing a build number",
  async (type, resource, field, state) => {
    const timestamp = "2026-03-03T01:00:00Z";
    const request = signed({
      data: {
        ...upload.data,
        type,
        attributes: { [field]: state, timestamp },
        relationships: { instance: { data: { type: resource, id: "v1" } } },
      },
    });
    expect((await receiver.fetch(request, env)).status).toBe(204);
    expect(events()).toMatchObject([
      { event_type: type, state, occurred_at: Date.parse(timestamp) },
    ]);
    expect(readSummary()).toBeNull();
  },
);

function fixture() {
  const build = (id: string, version: string, date: string) => ({
    type: "builds",
    id,
    attributes: {
      version,
      expired: false,
      uploadedDate: date,
      processingState: "VALID",
      notes: "private-note",
    },
    relationships: {
      preReleaseVersion: { data: { id: "release" } },
      buildBetaDetail: { data: { id: "beta-" + id } },
    },
  });
  const builds = {
    data: [
      build("recent", "8", "2026-02-02T00:00:00Z"),
      build("previous", "7", "2026-02-01T00:00:00Z"),
    ],
    included: [
      {
        type: "preReleaseVersions",
        id: "release",
        attributes: { platform: "IOS", version: "1.2.0" },
      },
      {
        type: "buildBetaDetails",
        id: "beta-recent",
        attributes: { internalBuildState: "READY_FOR_BETA_TESTING" },
      },
      {
        type: "buildBetaDetails",
        id: "beta-previous",
        attributes: { internalBuildState: "IN_BETA_TESTING" },
      },
    ],
  };
  const uploads: { data: unknown[] } = { data: [] };
  const store = {
    data: [
      {
        type: "appStoreVersions",
        id: "store",
        attributes: {
          platform: "IOS",
          versionString: "1.2.0",
          appVersionState: "PREPARE_FOR_SUBMISSION",
        },
        relationships: { build: { data: { id: "recent" } } },
      },
    ],
  };
  mock.mockImplementation(async (request, init) => {
    const u = new URL(String(request));
    expect(u.origin).toBe("https://api.appstoreconnect.apple.com");
    expect(init?.redirect).toBe("error");
    expect(init?.method ?? "GET").toBe("GET");
    switch (u.pathname) {
      case "/v1/builds":
        expect(u.searchParams.get("filter[app]")).toBe(env.APPLE_APP_ID);
        expect(u.searchParams.get("filter[preReleaseVersion.platform]")).toBe("IOS");
        return Response.json(builds);
      case "/v1/apps/1234567890/buildUploads":
        return Response.json(uploads);
      case "/v1/apps/1234567890/appStoreVersions":
        expect(u.searchParams.get("filter[versionString]")).toBe("1.2.0");
        return Response.json(store);
      case "/v1/builds/recent/buildBetaDetail":
        return Response.json({
          data: {
            id: "beta-recent",
            type: "buildBetaDetails",
            attributes: { internalBuildState: "IN_BETA_TESTING" },
          },
        });
      default:
        throw new Error("Unrecognized endpoint");
    }
  });
  return { builds, uploads, store };
}

it.each([undefined, "11111111-2222-3333-a444-555555555555"])(
  "signs a short-lived %s token and updates the exact project on cron",
  async (issuer) => {
    env.ASC_ISSUER_ID = issuer;
    fixture();
    await receiver.fetch(signed(), env);
    expect("fetch" in poller).toBe(false);
    await poller.scheduled({}, env);
    expect(mock).toHaveBeenCalledTimes(3);
    const authorization = new Headers(mock.mock.calls[0][1]?.headers).get("authorization")!;
    const [header, payload, signature] = authorization.slice("Bearer ".length).split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims.aud).toBe("appstoreconnect-v1");
    expect(claims.iss).toBe(issuer);
    expect(claims.sub).toBe(issuer ? undefined : "user");
    expect(claims.exp - claims.iat).toBe(300);
    expect(
      verify(
        "sha256",
        Buffer.from(header + "." + payload),
        { key: pair.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    expect(readSummary()).toEqual({
      app: "Example App",
      apple: {
        checkedAt: expect.any(Number),
        build: "8",
        version: "1.2.0",
        activeInternalBuild: "7",
        delivery: "valid",
        selection: "selected",
        storeState: "PREPARE_FOR_SUBMISSION",
      },
    });
    expect(events()[0].reconciled_at).toBe(readSummary().apple.checkedAt);
  },
);

it("uses beta details when omitted and polls only once for a redelivery", async () => {
  const { builds } = fixture();
  builds.included.splice(1, 1);
  const work: Promise<unknown>[] = [];
  const context = {
    waitUntil: (p: Promise<unknown>) => work.push(p),
  } as unknown as ExecutionContext;
  await worker.fetch(signed(), env, context);
  await worker.fetch(signed(), env, context);
  await Promise.all(work);
  expect(work).toHaveLength(1);
  expect(readSummary().apple.activeInternalBuild).toBe("8");
});

it("separates a newer upload from a processed binary and current store selection", async () => {
  const { uploads } = fixture();
  uploads.data.push({
    type: "buildUploads",
    id: "u2",
    attributes: {
      cfBundleShortVersionString: "1.2.0",
      cfBundleVersion: "9",
      platform: "IOS",
      createdDate: "2026-02-03T00:00:00Z",
      state: { state: "COMPLETE" },
    },
  });
  await reconcile(env);
  expect(readSummary().apple).toMatchObject({
    delivery: "received",
    build: "9",
    activeInternalBuild: "7",
    selection: "other",
  });
});

it("preserves confirmed data across API failures, stale runs and mismatched versions", async () => {
  sql.prepare("INSERT INTO apple_release VALUES ('sample',9007199254740991,'{}')").run();
  const { store } = fixture();
  await reconcile(env);
  expect(readSummary()).toEqual({});
  sql.exec("UPDATE apple_release SET checked_at=10");
  store.data[0].attributes.versionString = "2.0.0";
  await expect(reconcile(env)).rejects.toThrow("Unexpected App Store version");
  mock.mockResolvedValue(new Response("private response", { status: 429 }));
  await expect(reconcile(env)).rejects.toThrow("HTTP 429");
  expect(readSummary()).toEqual({});
});
