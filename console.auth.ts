import type {
  ConsoleAccess,
  ConsoleAuthAdapter,
  ConsoleAuthProvider,
} from "@hot-updater/console";
import type { D1Database } from "@cloudflare/workers-types";
import { betterAuth, type BetterAuthOptions } from "better-auth";

import {
  createIdentityDatabase,
  persistentAuthOptions,
  type IdentityDatabase,
} from "./auth/database";
import { allowsOrganizationRequest, projectOrganizations } from "./auth/organizations";
import { loadWorkspace, type HostProject } from "./auth/workspace";

const SESSION_MAX_AGE_SECONDS = 24 * 60 * 60;

type ConsoleRuntimeEnv = {
  HOT_UPDATER_CONSOLE_SIGN_IN?: unknown;
  HOT_UPDATER_CONSOLE_AUTH_MODE?: unknown;
  HOT_UPDATER_CONSOLE_PROJECT_ID?: unknown;
  AUTH_DB?: D1Database;
  BETTER_AUTH_SECRET?: unknown;
  BETTER_AUTH_URL?: unknown;
  GITHUB_CLIENT_ID?: unknown;
  GITHUB_CLIENT_SECRET?: unknown;
  GOOGLE_CLIENT_ID?: unknown;
  GOOGLE_CLIENT_SECRET?: unknown;
  HOT_UPDATER_CONSOLE_ALLOWED_EMAILS?: unknown;
  HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS?: unknown;
};

type CloudflareRequest = Request & {
  runtime?: {
    cloudflare?: {
      env?: ConsoleRuntimeEnv;
    };
  };
};

type ConsoleAuthSettings = {
  passwordEnabled: boolean;
  database?: IdentityDatabase;
  host?: HostProject;
  allowedEmails: ReadonlySet<string>;
  allowedEmailDomains: ReadonlySet<string>;
  baseURL: string;
  providers: readonly ConsoleAuthProvider[];
  secret: string;
  socialProviders: NonNullable<BetterAuthOptions["socialProviders"]>;
};

type ConsoleSession = {
  user: {
    email: string;
    emailVerified: boolean;
    image?: string | null;
    name?: string | null;
  };
};

const readString = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const readNodeEnv = (): ConsoleRuntimeEnv => {
  if (typeof process === "undefined") {
    return {};
  }
  return process.env;
};

export const getConsoleRuntimeEnv = (
  request: Request,
  nodeEnv: ConsoleRuntimeEnv = readNodeEnv(),
): ConsoleRuntimeEnv => ({
  ...nodeEnv,
  ...(request as CloudflareRequest).runtime?.cloudflare?.env,
});

const parseBaseURL = (value: unknown) => {
  const rawURL = readString(value);
  if (!rawURL) {
    throw new Error("BETTER_AUTH_URL is required.");
  }

  const url = new URL(rawURL);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error("BETTER_AUTH_URL must be an origin without a path.");
  }

  const isLocalHTTP =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !isLocalHTTP) {
    throw new Error(
      "BETTER_AUTH_URL must use HTTPS outside localhost development.",
    );
  }

  return url.origin;
};

const parseAllowedEmails = (value: unknown) => {
  const emails = new Set(
    (readString(value) ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );

  for (const email of emails) {
    if (email.includes("*") || !/^[^@\s]+@[^@\s]+$/u.test(email)) {
      throw new Error(
        "HOT_UPDATER_CONSOLE_ALLOWED_EMAILS must contain full email addresses only.",
      );
    }
  }

  return emails;
};

const parseAllowedEmailDomains = (value: unknown) => {
  const domains = new Set(
    (readString(value) ?? "")
      .split(",")
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean),
  );

  for (const domain of domains) {
    const labels = domain.split(".");
    if (
      domain.length > 253 ||
      labels.length < 2 ||
      labels.some(
        (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
      )
    ) {
      throw new Error(
        "HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS must contain domain names only (e.g. example.com), without @ or wildcards.",
      );
    }
  }

  return domains;
};

const parseProvider = (
  env: ConsoleRuntimeEnv,
  provider: ConsoleAuthProvider,
) => {
  const prefix = provider === "google" ? "GOOGLE" : "GITHUB";
  const clientId = readString(env[`${prefix}_CLIENT_ID`]);
  const clientSecret = readString(env[`${prefix}_CLIENT_SECRET`]);

  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error(
      `${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET must be configured together.`,
    );
  }

  return clientId && clientSecret ? { clientId, clientSecret } : null;
};

export const resolveConsoleAuthSettings = (
  env: ConsoleRuntimeEnv,
): ConsoleAuthSettings => {
  const secret = readString(env.BETTER_AUTH_SECRET);
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
  }

  const google = parseProvider(env, "google");
  const github = parseProvider(env, "github");
  const providers: ConsoleAuthProvider[] = [];
  const socialProviders: NonNullable<BetterAuthOptions["socialProviders"]> = {};

  if (google) {
    providers.push("google");
    socialProviders.google = {
      ...google,
      mapProfileToUser(profile) {
        const emailDomain = /^[^@\s]+@([^@\s]+)$/u.exec(
          profile.email.trim().toLowerCase(),
        )?.[1];
        return {
          emailVerified:
            profile.email_verified === true &&
            emailDomain !== undefined &&
            (emailDomain === "gmail.com" ||
              emailDomain === profile.hd?.toLowerCase()),
        };
      },
    };
  }
  if (github) {
    providers.unshift("github");
    socialProviders.github = {
      ...github,
      scope: ["user:email"],
    };
  }
  const signIn = env.HOT_UPDATER_CONSOLE_SIGN_IN ?? "oauth";
  if (signIn !== "oauth" && signIn !== "password") {
    throw new Error("Unknown HOT_UPDATER_CONSOLE_SIGN_IN.");
  }
  const passwordEnabled = signIn === "password";
  if (passwordEnabled && (providers.length || env.HOT_UPDATER_CONSOLE_AUTH_MODE !== "organization")) {
    throw new Error("Password sign-in requires organization mode without OAuth.");
  }
  if (!passwordEnabled && providers.length === 0) {
    throw new Error("Configure at least one Google or GitHub OAuth provider.");
  }

  const allowedEmails = parseAllowedEmails(env.HOT_UPDATER_CONSOLE_ALLOWED_EMAILS);
  const allowedEmailDomains = parseAllowedEmailDomains(
    env.HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS,
  );
  if (allowedEmails.size === 0 && allowedEmailDomains.size === 0) {
    throw new Error(
      "Configure at least one entry in HOT_UPDATER_CONSOLE_ALLOWED_EMAILS or HOT_UPDATER_CONSOLE_ALLOWED_EMAIL_DOMAINS.",
    );
  }

  const mode = env.HOT_UPDATER_CONSOLE_AUTH_MODE ?? "cookie";
  if (mode !== "cookie" && mode !== "d1" && mode !== "organization") {
    throw new Error("Unknown HOT_UPDATER_CONSOLE_AUTH_MODE.");
  }
  if (mode !== "cookie" && typeof env.AUTH_DB?.prepare !== "function") {
    throw new Error("Persistent console authentication requires an AUTH_DB binding.");
  }
  if (mode === "cookie" && env.AUTH_DB) {
    throw new Error("Set HOT_UPDATER_CONSOLE_AUTH_MODE when binding AUTH_DB.");
  }

  const database = env.AUTH_DB ? createIdentityDatabase(env.AUTH_DB) : undefined;
  const baseURL = parseBaseURL(env.BETTER_AUTH_URL);
  const currentProjectId = readString(env.HOT_UPDATER_CONSOLE_PROJECT_ID);
  if (mode === "organization" && (!currentProjectId || !baseURL.startsWith("https://"))) {
    throw new Error("Organization access requires HOT_UPDATER_CONSOLE_PROJECT_ID and HTTPS.");
  }
  if (currentProjectId && mode !== "organization") {
    throw new Error("A console project requires organization access.");
  }

  return {
    passwordEnabled,
    database,
    host: database && currentProjectId ? { database, currentProjectId, baseURL } : undefined,
    allowedEmails,
    allowedEmailDomains,
    baseURL,
    providers,
    secret,
    socialProviders,
  };
};

export const createBetterAuthOptions = (
  settings: ConsoleAuthSettings,
): BetterAuthOptions => ({
  ...(settings.database
    ? persistentAuthOptions(settings.database)
    : {
        account: {
          storeAccountCookie: true,
          storeStateStrategy: "cookie" as const,
        },
      }),
  plugins: settings.host ? [projectOrganizations(settings.host)] : [],
  appName: "Hot Updater Console",
  basePath: "/api/auth",
  baseURL: settings.baseURL,
  secret: settings.secret,
  session: {
    cookieCache: settings.database ? { enabled: false } : {
      enabled: true,
      maxAge: SESSION_MAX_AGE_SECONDS,
      refreshCache: true,
      strategy: "jwe",
      // Re-authenticate sessions created before Google's hosted-domain check.
      version: "2",
    },
    expiresIn: SESSION_MAX_AGE_SECONDS,
  },
  ...(settings.passwordEnabled ? {
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: true,
    },
    rateLimit: { enabled: true, storage: "database" as const },
  } : {}),
  socialProviders: settings.socialProviders,
  trustedOrigins: [settings.baseURL],
});

const allowsEmail = (
  email: string,
  allowedEmails: ReadonlySet<string>,
  allowedEmailDomains: ReadonlySet<string>,
) => {
  const normalizedEmail = email.trim().toLowerCase();
  const emailDomain = /^[^@\s]+@([^@\s]+)$/u.exec(normalizedEmail)?.[1];
  return allowedEmails.has(normalizedEmail) ||
    (emailDomain !== undefined && allowedEmailDomains.has(emailDomain));
};

export const toConsoleAccess = (
  session: ConsoleSession | null,
  allowedEmails: ReadonlySet<string>,
  allowedEmailDomains: ReadonlySet<string> = new Set(),
): ConsoleAccess => {
  if (!session) {
    return { status: "unauthenticated" };
  }

  const principal = {
    email: session.user.email,
    image: session.user.image,
    name: session.user.name,
  };
  if (
    session.user.emailVerified !== true ||
    !allowsEmail(session.user.email, allowedEmails, allowedEmailDomains)
  ) {
    return { principal, status: "forbidden" };
  }

  return { principal, status: "authorized" };
};

const getAuth = (request: Request) => {
  const settings = resolveConsoleAuthSettings(getConsoleRuntimeEnv(request));
  return {
    auth: betterAuth(createBetterAuthOptions(settings)),
    settings,
  };
};

// Persistent accounts need only the OAuth and session endpoints the console uses.
const signInPaths = new Set([
  "/api/auth/sign-in/social",
  "/api/auth/callback/google",
  "/api/auth/callback/github",
  "/api/auth/get-session",
  "/api/auth/sign-out",
  "/api/auth/error",
]);

const consoleAuth = {
  async getAccess(request: Request) {
    const { auth, settings } = getAuth(request);
    const session = await auth.api.getSession({ headers: request.headers });
    const access = toConsoleAccess(
      session,
      settings.allowedEmails,
      settings.allowedEmailDomains,
    );
    if (!settings.host || !session || access.status !== "authorized") {
      return access;
    }
    const workspace = new URL(request.url).origin === settings.baseURL
      ? await loadWorkspace(settings.host, session.user.id)
      : null;
    if (!workspace) {
      return {
        status: "forbidden",
        principal: { ...access.principal, requiresProjectAccess: true },
      };
    }
    return { status: "authorized", principal: { ...access.principal, workspace } };
  },
  isPasswordEnabled(request: Request) {
    return resolveConsoleAuthSettings(getConsoleRuntimeEnv(request)).passwordEnabled;
  },
  async getProviders(request: Request) {
    return resolveConsoleAuthSettings(getConsoleRuntimeEnv(request)).providers;
  },
  async handle(request: Request) {
    const { auth, settings } = getAuth(request);
    const url = new URL(request.url);
    if (settings.host && url.origin !== settings.baseURL) {
      return new Response("Forbidden", { status: 403 });
    }
    if (settings.passwordEnabled && url.pathname === "/api/auth/sign-in/email") {
      if (request.method !== "POST" || request.headers.get("origin") !== settings.baseURL) {
        return new Response("Forbidden", { status: 403 });
      }
      return auth.handler(request);
    }
    if (!settings.database || signInPaths.has(url.pathname)) {
      return auth.handler(request);
    }
    if (!settings.host || !url.pathname.startsWith("/api/auth/organization/")) {
      return new Response("Not found", { status: 404 });
    }
    const session = await auth.api.getSession({ headers: request.headers });
    const allowed = (email: string) =>
      allowsEmail(email, settings.allowedEmails, settings.allowedEmailDomains);
    if (
      !session?.user.emailVerified ||
      !allowed(session.user.email) ||
      !(await allowsOrganizationRequest(request, settings.host, session.user.id, allowed))
    ) {
      return new Response("Forbidden", { status: 403 });
    }
    return auth.handler(request);
  },
} satisfies ConsoleAuthAdapter & { isPasswordEnabled(request: Request): boolean };

export default consoleAuth;
