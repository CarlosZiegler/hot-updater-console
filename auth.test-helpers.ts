import { readFile } from "node:fs/promises";
import type { D1Database } from "@cloudflare/workers-types";
import { getCookies } from "better-auth/cookies";
import { makeSignature } from "better-auth/crypto";
import { getPlatformProxy } from "wrangler";

import { createBetterAuthOptions, resolveConsoleAuthSettings } from "./console.auth";

export const testEnv = {
  BETTER_AUTH_SECRET: "a-secure-test-secret-with-32-characters",
  BETTER_AUTH_URL: "https://console.example.com",
  GOOGLE_CLIENT_ID: "google-client-id",
  GOOGLE_CLIENT_SECRET: "google-client-secret",
  HOT_UPDATER_CONSOLE_AUTH_MODE: "d1",
  HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS: "example.com",
};

export const openLocalDatabase = async (...migrations: string[]) => {
  const { env, dispose } = await getPlatformProxy<{ AUTH_DB: D1Database }>({
    configPath: "auth/wrangler.test.jsonc",
    envFiles: [],
    persist: false,
    remoteBindings: false,
  });
  const db = env.AUTH_DB;
  try {
    for (const migration of ["0001_identity", ...migrations]) {
      const sql = await readFile(`auth/migrations/${migration}.sql`, "utf8");
      const statements = sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      await db.batch(statements.map((s) => db.prepare(s)));
    }
    return { db, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
};

export const testSession = async (db: D1Database, id: string, verified = true) => {
  const settings = resolveConsoleAuthSettings({ ...testEnv, AUTH_DB: db });
  const options = createBetterAuthOptions(settings);
  const token = crypto.randomUUID();
  await db.batch([
    db
      .prepare(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 1)`)
      .bind(id, id, `${id}@example.com`, Number(verified)),
    db
      .prepare(`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, token, id, Date.now() + 86400000, Date.now(), Date.now()),
  ]);
  const signature = await makeSignature(token, settings.secret);
  return `${getCookies(options).sessionToken.name}=${token}.${signature}`;
};

export const requestFor = (
  db: D1Database,
  cookie: string,
  settings: Record<string, unknown> = {},
  path = "/",
  body?: Record<string, unknown>,
) => {
  const env = { ...testEnv, AUTH_DB: db, ...settings };
  const request = new Request(new URL(path, env.BETTER_AUTH_URL), {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      origin: env.BETTER_AUTH_URL,
      cookie,
    },
    body: JSON.stringify(body),
  });
  return Object.assign(request, { runtime: { cloudflare: { env } } });
};
