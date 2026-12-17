import type { D1Database } from "@cloudflare/workers-types";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";

import * as schema from "./schema";

export const createIdentityDatabase = (binding: D1Database) => drizzle(binding, { schema });

export type IdentityDatabase = ReturnType<typeof createIdentityDatabase>;

export const persistentAuthOptions = (database: IdentityDatabase) => ({
  database: drizzleAdapter(database, {
    provider: "sqlite",
    schema,
    transaction: false,
  }),
  advanced: { cookiePrefix: "console-d1" },
  account: {
    encryptOAuthTokens: true,
    accountLinking: { enabled: false },
  },
});
