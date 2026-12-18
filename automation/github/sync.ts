import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Run = {
  id: number;
  run_number: number;
  run_attempt: number;
  path: string;
  status: string;
  conclusion: string;
  head_repository?: { full_name: string };
  head_branch: string;
  run_started_at: string;
  updated_at: string;
};
type Config = {
  app: string;
  repository: string;
  workflow: string;
  branches: string[];
  wrangler: string;
  gh: string;
};
type Notice = { title: string; message: string };

function validate(config: Config) {
  if (
    !/^[a-z0-9-]{1,60}$/.test(config.app) ||
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(config.repository) ||
    !/^[a-zA-Z0-9_-]+\.yml$/.test(config.workflow) ||
    !Array.isArray(config.branches) ||
    !config.branches.length ||
    !config.gh.startsWith("/") ||
    !config.wrangler.startsWith("/")
  )
    throw Error("Invalid configuration");
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const states = new Map([
  ["success", "completed"],
  ["failure", "failed"],
  ["timed_out", "failed"],
  ["cancelled", "cancelled"],
]);

// Project only completed runs of the approved workflow. Never read build logs.
export function projectRun(config: Config, run: Run, notices: Notice[]) {
  validate(config);
  const state = states.get(run.conclusion);
  const start = Date.parse(run.run_started_at);
  const end = Date.parse(run.updated_at);
  if (
    !state ||
    run.status !== "completed" ||
    run.path !== ".github/workflows/" + config.workflow ||
    run.head_repository?.full_name !== config.repository ||
    !config.branches.includes(run.head_branch) ||
    ![run.id, run.run_number, run.run_attempt, start, end].every(positive) ||
    end < start
  )
    return null;
  const id = ["github", config.app, config.repository, run.id, run.run_attempt].join(":");
  const duration = Math.floor((end - start) / 1000);
  const label = "GitHub Actions #" + run.run_number + " · attempt " + run.run_attempt;
  const metrics = notices
    .filter((n) => n.title === "Xcode cache")
    .map((n) => /^(\d{1,8})\/(\d{1,8})$/.exec(n.message))
    .filter((m) => m && Number(m[1]) <= Number(m[2]));
  const metric = metrics.length === 1 ? metrics[0] : null;
  const hits = metric ? Number(metric[1]) : "NULL";
  const tasks = metric ? Number(metric[2]) : "NULL";
  const sql = [
    "INSERT INTO managed_activity(id,app_id,action,state,created_at,user_id) VALUES ('" +
      id +
      "','" +
      config.app +
      "','" +
      label +
      "','" +
      state +
      "'," +
      start +
      ",NULL) ON CONFLICT(id) DO NOTHING",
    "INSERT INTO managed_ci_run(activity_id,duration_seconds,cache_hits,cache_tasks) VALUES ('" +
      id +
      "'," +
      duration +
      "," +
      hits +
      "," +
      tasks +
      ") ON CONFLICT(activity_id) DO UPDATE SET cache_hits=excluded.cache_hits,cache_tasks=excluded.cache_tasks WHERE managed_ci_run.cache_hits IS NULL AND excluded.cache_hits IS NOT NULL",
  ];
  const build = notices.find((n) => n.title === "Hot Updater iOS");
  const info =
    build &&
    /^([a-f0-9-]{36}) ([a-z0-9._-]{1,40}) (\d{1,5}(?:\.\d{1,5}){1,2}) (\d{1,9}) (none|testflight)$/.exec(
      build.message,
    );
  if (info && state === "completed") {
    const [, key, channel, version, number, target] = info;
    sql.push(
      "INSERT INTO managed_build(app_id,id,platform,version,channel,source,created_at,cache) VALUES ('" +
        config.app +
        "','" +
        key +
        "','ios','" +
        version +
        " (" +
        number +
        ")','" +
        channel +
        "','Hot Updater'," +
        end +
        ",NULL) ON CONFLICT(app_id,id) DO NOTHING",
    );
    if (target === "testflight")
      sql.push(
        "INSERT INTO managed_activity(id,app_id,action,state,created_at,user_id) VALUES ('" +
          id +
          ":submit','" +
          config.app +
          "','submit','completed'," +
          end +
          ",NULL) ON CONFLICT(id) DO NOTHING",
      );
  }
  return { id, sql };
}

function execute(command: string, args: string[]) {
  const output = execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 60_000,
    env: { ...process.env, CI: "true", GH_PROMPT_DISABLED: "1", WRANGLER_SEND_METRICS: "false" },
  });
  return JSON.parse(output);
}

function sync() {
  const dir = join(homedir(), ".config/hu");
  const config: Config = JSON.parse(readFileSync(join(dir, "github.json"), "utf8"));
  validate(config);
  const api = (path: string) =>
    execute(config.gh, ["api", "repos/" + config.repository + "/" + path]);
  const d1 = (sql: string) => {
    const rows = execute(config.wrangler, [
      "d1",
      "execute",
      "AUTH_DB",
      "--config",
      join(dir, "ci-db.json"),
      "--remote",
      "--json",
      "--command",
      sql,
    ]);
    if (!Array.isArray(rows) || !rows.length || rows.some((r) => r.success !== true))
      throw Error("Database operation failed");
    return rows[0].results;
  };
  const existing = new Set(
    d1(
      "SELECT activity_id FROM managed_ci_run JOIN managed_activity ON activity_id=id WHERE app_id='" +
        config.app +
        "' ORDER BY created_at DESC LIMIT 100",
    ).map((r: { activity_id: string }) => r.activity_id),
  );
  const runs: Run[] = api(
    "actions/workflows/" + config.workflow + "/runs?per_page=30",
  ).workflow_runs;
  const publish = process.argv.length === 3 && process.argv[2] === "--publish";
  let imported = 0;
  for (const run of runs) {
    const row = projectRun(config, run, []);
    if (!row || existing.has(row.id)) continue;
    const jobs = api("actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs").jobs;
    const job = jobs.find((j: { name: string }) => j.name === "ios");
    const notes =
      job && positive(job.id) ? api("check-runs/" + job.id + "/annotations?per_page=100") : [];
    const result = projectRun(config, run, notes);
    if (!result) continue;
    if (publish) d1(result.sql.join("; "));
    imported++;
  }
  console.log((publish ? "Imported " : "Would import ") + imported + " workflow runs.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    sync();
  } catch {
    console.error("GitHub sync failed. Check project settings, GitHub access and D1.");
    process.exitCode = 1;
  }
}
