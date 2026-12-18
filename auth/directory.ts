import type { AppContext } from "./apps";

const day = 86_400_000;
const allowed = `
 SELECT a.id FROM managed_app a JOIN managed_app_access g ON g.app_id = a.id
 WHERE a.organization_id = ? AND g.user_id = ?
`;

type Daily = {
  day: number;
  ios: number;
  android: number;
  builds: number;
  operations: number;
  failed: number;
};
type Item = {
  id: string;
  png: string | null;
  latestBuild: number | null;
  latestVersion: string | null;
  latestPlatform: string | null;
  latestAction: string | null;
  latestState: string | null;
  latestOperation: number | null;
};

// Bound the chart to UTC days. Both queries enforce the current grant and
// organization, including for members with access to only one project.
export async function readDirectory({ db, organizationId, userId }: AppContext) {
  const now = Date.now();
  const today = Math.floor(now / day);
  const start = (today - 89) * day;
  const [items, totals] = await db.batch([
    db
      .prepare(`
      SELECT a.id, i.png, b.created_at latestBuild, b.version latestVersion,
        b.platform latestPlatform, e.created_at latestOperation, e.action latestAction, e.state latestState
      FROM (${allowed}) a
      LEFT JOIN managed_app_icon i ON i.app_id = a.id
      LEFT JOIN managed_build b ON b.rowid = (
        SELECT rowid FROM managed_build WHERE app_id = a.id AND created_at <= ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1)
      LEFT JOIN managed_activity e ON e.rowid = (
        SELECT rowid FROM managed_activity WHERE app_id = a.id AND created_at <= ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1)
    `)
      .bind(organizationId, userId, now, now),
    db
      .prepare(`
      WITH visible AS (${allowed}), history AS (
        SELECT app_id, created_at, lower(platform) platform, 1 build, 0 failed
        FROM managed_build WHERE app_id IN (SELECT id FROM visible) AND created_at BETWEEN ? AND ?
        UNION ALL
        SELECT app_id, created_at, '', 0, state = 'failed'
        FROM managed_activity WHERE app_id IN (SELECT id FROM visible) AND created_at BETWEEN ? AND ?
      )
      SELECT app_id id, CAST(created_at / 86400000 AS INTEGER) day,
        sum(platform = 'ios') ios, sum(platform = 'android') android,
        sum(build) builds, sum(1 - build) operations, sum(failed) failed
      FROM history GROUP BY app_id, day ORDER BY day
    `)
      .bind(organizationId, userId, start, now, start, now),
  ]);
  const summaries = new Map<string, Omit<Item, "id" | "png"> & { daily: Daily[]; icon?: string }>();
  for (const { id, png, ...entry } of items.results as Item[]) {
    summaries.set(id, { ...entry, daily: [], ...(png ? { icon: png } : {}) });
  }
  for (const { id, ...entry } of totals.results as (Daily & { id: string })[]) {
    summaries.get(id)?.daily.push(entry);
  }
  return { today, summaries };
}
