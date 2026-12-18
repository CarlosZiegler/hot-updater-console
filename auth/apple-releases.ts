import type { D1Database } from "@cloudflare/workers-types";

export type ReleaseBindings = { RELEASE_DB?: D1Database; MANAGED_APPLE_PROJECT?: string };

function releaseFields(raw: string, shared: boolean) {
  try {
    const summary = JSON.parse(raw);
    if (shared && (summary.app ?? summary.apple?.app) !== "Pomina") return null;
    const { checkedAt, version, build, activeInternalBuild, delivery, storeState, selection } =
      summary.apple;
    const field = (x: unknown): x is string =>
      typeof x === "string" && /^[a-zA-Z0-9_.-]{1,60}$/.test(x);
    if (
      Number.isSafeInteger(checkedAt) &&
      checkedAt > 0 &&
      checkedAt <= Date.now() + 60_000 &&
      field(version) &&
      field(build) &&
      field(delivery) &&
      field(selection) &&
      (activeInternalBuild === null || field(activeInternalBuild)) &&
      (storeState === null || field(storeState))
    )
      return { checkedAt, version, build, activeInternalBuild, delivery, storeState, selection };
  } catch {
    // An incomplete feed must not hide build history.
  }
  return null;
}

// Call only after resolving current access. The legacy row belongs to one app
// by explicit binding, never to an app that happens to use the same slug.
export async function appleReleases(env: ReleaseBindings, ids: string[]) {
  const out = new Map<string, NonNullable<ReturnType<typeof releaseFields>>>();
  const db = env.RELEASE_DB;
  if (!db) return out;
  const keys = new Map(
    ids
      .filter((id) => id !== "shared")
      .map((id) => [id === env.MANAGED_APPLE_PROJECT ? "shared" : id, id]),
  );
  const list = [...keys.keys()];
  for (let i = 0; i < list.length; i += 90) {
    const chunk = list.slice(i, i + 90);
    const rows = await db
      .prepare(
        "SELECT project_id,summary FROM apple_release WHERE project_id IN (" +
          chunk.map(() => "?").join(",") +
          ")",
      )
      .bind(...chunk)
      .all<{ project_id: string; summary: string }>()
      .catch(() => null);
    for (const row of rows?.results ?? []) {
      const id = keys.get(row.project_id);
      const release = releaseFields(row.summary, row.project_id === "shared");
      if (id && release) out.set(id, release);
    }
  }
  return out;
}
