import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "./config.ts";
import { receive } from "./receiver.ts";
import { reconcile } from "./poller.ts";

export default {
  fetch(request: Request, env: Env, context: ExecutionContext) {
    return receive(request, env, () => {
      if (env.ASC_PRIVATE_KEY) context.waitUntil(reconcile(env));
    });
  },
  scheduled(_event: unknown, env: Env) {
    if (env.ASC_PRIVATE_KEY || env.ASC_KEY_ID || env.ASC_ISSUER_ID) return reconcile(env);
  },
};
