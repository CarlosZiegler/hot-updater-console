import { appleToken } from "./auth.ts";
import { target, type Env } from "./config.ts";

type Fields = Record<string, unknown>;

function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Missing Apple resource.");
  return value as Fields;
}

function text(value: unknown, pattern: RegExp) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Unexpected Apple field.");
  return value;
}

function time(value: unknown) {
  const ms = Date.parse(text(value, /^\d{4}-\d{2}-\d{2}T/));
  if (!Number.isFinite(ms)) throw new Error("Invalid Apple date.");
  return ms;
}

const buildNumber = /^[1-9]\d{0,8}$/;
const versionNumber = /^\d{1,10}(?:\.\d{1,10}){1,2}$/;
const status = /^[A-Z_]{1,60}$/;
const identifier = /^[a-zA-Z0-9-]{1,96}$/;

function resource(value: unknown) {
  const row = object(value);
  return {
    id: text(row.id, identifier),
    type: row.type,
    attributes: object(row.attributes),
    related(name: string) {
      const field = object(row.relationships ?? {})[name];
      if (!field) return undefined;
      const data = object(field).data;
      return data === null || data === undefined ? data : text(object(data).id, identifier);
    },
  };
}

async function projectApple(env: Env) {
  const { id } = target(env);
  const token = await appleToken(env);
  async function get(path: string, params: Record<string, string> = {}) {
    const url = new URL("https://api.appstoreconnect.apple.com/v1/" + path);
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error("Apple read failed (HTTP " + response.status + ").");
    return object(await response.json());
  }

  async function list(path: string, params: Record<string, string>, type: string) {
    const page = await get(path, params);
    if (!Array.isArray(page.data)) throw new Error("Invalid Apple page.");
    const rows = page.data.map(resource);
    if (rows.some((row) => row.type !== type)) throw new Error("Unexpected Apple resource type.");
    const included = Array.isArray(page.included) ? page.included.map(resource) : [];
    return { rows, included };
  }

  const [history, uploads] = await Promise.all([
    list(
      "builds",
      {
        "filter[app]": id,
        "filter[preReleaseVersion.platform]": "IOS",
        include: "preReleaseVersion,buildBetaDetail",
        "fields[builds]":
          "version,uploadedDate,processingState,expired,preReleaseVersion,buildBetaDetail",
        "fields[preReleaseVersions]": "version,platform",
        "fields[buildBetaDetails]": "internalBuildState",
        sort: "-uploadedDate",
        limit: "50",
      },
      "builds",
    ),
    list(
      "apps/" + id + "/buildUploads",
      {
        "filter[platform]": "IOS",
        limit: "200",
        "fields[buildUploads]":
          "createdDate,cfBundleVersion,cfBundleShortVersionString,state,platform",
      },
      "buildUploads",
    ),
  ]);

  const builds = history.rows
    .map((row) => {
      const a = row.attributes;
      const include = (name: string, type: string) =>
        history.included.find((item) => item.type === type && item.id === row.related(name))
          ?.attributes;
      const release = include("preReleaseVersion", "preReleaseVersions");
      if (release?.platform !== "IOS" || typeof a.expired !== "boolean")
        throw new Error("Missing iOS build information.");
      return {
        id: row.id,
        version: text(release.version, versionNumber),
        build: text(a.version, buildNumber),
        at: time(a.uploadedDate),
        expired: a.expired,
        processing: text(a.processingState, status),
        internal: include("buildBetaDetail", "buildBetaDetails")?.internalBuildState,
      };
    })
    .sort((a, b) => b.at - a.at);

  const upload = uploads.rows
    .map((row) => {
      if (row.attributes.platform !== "IOS") throw new Error("Unexpected upload platform.");
      return { at: time(row.attributes.createdDate), ...row };
    })
    .sort((a, b) => b.at - a.at)[0];

  const latest = builds[0];
  const pending = upload && (!latest || upload.at > latest.at) ? upload.attributes : undefined;
  if (!latest && !pending) throw new Error("No identifiable iOS build.");
  const version = pending
    ? text(pending.cfBundleShortVersionString, versionNumber)
    : latest.version;
  const build = pending ? text(pending.cfBundleVersion, buildNumber) : latest.build;
  const matching = builds.filter((item) => item.version === version);
  const exact = matching.find((item) => item.build === build);

  if (exact && exact.processing === "VALID" && !exact.expired && !exact.internal) {
    const detail = resource((await get("builds/" + exact.id + "/buildBetaDetail")).data);
    if (detail.type !== "buildBetaDetails") throw new Error("Missing Apple beta details.");
    exact.internal = text(detail.attributes.internalBuildState, status);
  }
  const active = matching.find(
    (item) => item.processing === "VALID" && !item.expired && item.internal === "IN_BETA_TESTING",
  );

  const { rows } = await list(
    "apps/" + id + "/appStoreVersions",
    {
      "filter[versionString]": version,
      "filter[platform]": "IOS",
      include: "build",
      "fields[appStoreVersions]": "versionString,platform,appVersionState,appStoreState,build",
      "fields[builds]": "version",
      limit: "2",
    },
    "appStoreVersions",
  );
  const store = rows[0];
  if (
    rows.length > 1 ||
    (store && (store.attributes.platform !== "IOS" || store.attributes.versionString !== version))
  ) {
    throw new Error("Unexpected App Store version.");
  }
  const selected = store?.related("build");
  function delivery() {
    if (exact) {
      if (exact.expired) return "expired";
      switch (exact.processing) {
        case "VALID":
          return "valid";
        case "PROCESSING":
          return "processing";
        case "INVALID":
        case "FAILED":
          return "failed";
        default:
          return "unknown";
      }
    }
    switch (object(pending?.state).state) {
      case "AWAITING_UPLOAD":
        return "pending";
      case "PROCESSING":
        return "processing";
      case "COMPLETE":
        return "received";
      case "FAILED":
        return "failed";
      default:
        return "unknown";
    }
  }

  return {
    version,
    build,
    activeInternalBuild: active?.build ?? null,
    delivery: delivery(),
    storeState: store
      ? text(store.attributes.appVersionState ?? store.attributes.appStoreState, status)
      : null,
    selection:
      selected === undefined
        ? "unknown"
        : selected === null
          ? "none"
          : selected === exact?.id
            ? "selected"
            : "other",
  };
}

export async function reconcile(env: Env) {
  const { project, id, name } = target(env);
  const checkedAt = Date.now();
  const status = await projectApple(env);
  const summary = JSON.stringify({ app: name, apple: { checkedAt, ...status } });
  await env.RELEASE_DB.batch([
    env.RELEASE_DB.prepare(
      "INSERT INTO apple_release (project_id, checked_at, summary) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET checked_at=excluded.checked_at,summary=excluded.summary WHERE excluded.checked_at>apple_release.checked_at",
    ).bind(project, checkedAt, summary),
    env.RELEASE_DB.prepare(
      "UPDATE apple_webhook_event SET reconciled_at=? WHERE project_id=? AND app_id=? AND received_at<=? AND reconciled_at IS NULL",
    ).bind(checkedAt, project, id, checkedAt),
  ]);
}

export default {
  scheduled(_event: unknown, env: Env) {
    return reconcile(env);
  },
};
