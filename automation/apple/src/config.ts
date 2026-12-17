import type { D1Database } from "@cloudflare/workers-types";

export interface Env {
  RELEASE_DB: D1Database;
  PROJECT_ID: string;
  APPLE_APP_ID: string;
  APP_NAME?: string;
  APPLE_WEBHOOK_SECRET?: string;
  ASC_KEY_ID?: string;
  ASC_ISSUER_ID?: string;
  ASC_PRIVATE_KEY?: string;
}

export function target(env: Env) {
  const { PROJECT_ID: project, APPLE_APP_ID: id } = env;
  const name = env.APP_NAME ?? project;
  if (
    !project ||
    !/^[a-z0-9-]{1,60}$/.test(project) ||
    !id ||
    !/^[1-9]\d{0,19}$/.test(id) ||
    !/^[a-zA-Z0-9._+() -]{1,100}$/.test(name)
  ) {
    throw new Error("Missing or invalid Apple project configuration.");
  }
  return { project, id, name };
}
