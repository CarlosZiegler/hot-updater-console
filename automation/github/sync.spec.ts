import { expect, it } from "vitest";
import { projectRun } from "./sync";
import { openLocalDatabase } from "../../auth.test-helpers";

const config = {
  app: "test",
  repository: "demo/mobile",
  workflow: "ios.yml",
  branches: ["main"],
  wrangler: "/tool",
  gh: "/gh",
};
const run = {
  id: 25,
  run_number: 10,
  run_attempt: 1,
  path: ".github/workflows/ios.yml",
  head_branch: "main",
  head_repository: { full_name: "demo/mobile" },
  status: "completed",
  conclusion: "success",
  run_started_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-01T10:02:30Z",
};
it("accepts only completed runs from the configured repository and branches", () => {
  for (const patch of [
    { head_repository: { full_name: "else/mobile" } },
    { head_branch: "fork" },
    { path: "other" },
    { status: "queued" },
    { id: NaN },
  ])
    expect(projectRun(config, { ...run, ...patch }, [])).toBeNull();
  expect(() => projectRun({ ...config, app: "'invalid" }, run, [])).toThrow();
  expect(
    projectRun(config, run, [{ title: "Xcode cache", message: "private" }])?.sql.join(" "),
  ).not.toContain("private");
});
it("imports each attempt once and only records explicit TestFlight submissions", async () => {
  const { db, dispose } = await openLocalDatabase(
    "0002_organizations",
    "0004_apps",
    "0005_operations",
    "0013_ci_runs",
  );
  try {
    await db.batch([
      db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('o','Demo','demo',1)"),
      db.prepare("INSERT INTO managed_app VALUES ('test','o','Demo','demo',1)"),
    ]);
    const notes = [
      { title: "Xcode cache", message: "8/12" },
      {
        title: "Hot Updater iOS",
        message: "11111111-2222-3333-4444-555555555555 production 1.0.1 3 testflight",
      },
    ];
    for (const input of [run, run, { ...run, run_attempt: 2, conclusion: "failure" }]) {
      const projected = projectRun(config, input, notes)!;
      await db.batch(projected.sql.map((sql) => db.prepare(sql)));
    }
    expect(await db.prepare("SELECT count(*) n FROM managed_activity").first("n")).toBe(3);
    expect(await db.prepare("SELECT count(*) n FROM managed_build").first("n")).toBe(1);
    expect(
      await db
        .prepare("SELECT duration_seconds, cache_hits,cache_tasks FROM managed_ci_run")
        .first(),
    ).toEqual({ duration_seconds: 150, cache_hits: 8, cache_tasks: 12 });
  } finally {
    await dispose();
  }
});
