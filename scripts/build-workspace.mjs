import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const host = fileURLToPath(new URL("../", import.meta.url));
const [source, destination] = process.argv.slice(2);
assert(source, "Pass the path to the Hot Updater monorepo checkout.");
const ui = resolve(source, "packages/console");
const read = (file) => readFile(file, "utf8");
const { name, version } = JSON.parse(await read(join(ui, "package.json")));
assert.equal(name, "@hot-updater/console");
assert.equal(version, "1.2.12", "Review the server and adapter versions before upgrading.");
const manifest = JSON.parse(await read(join(host, "package.json")));
const stage = await mkdtemp(join(tmpdir(), "console-workspace-"));
const run = (cwd, ...args) => execFileSync("pnpm", args, { cwd, stdio: "inherit" });

try {
  // Package the already-built UI so the host sees the same exports as a user.
  run(ui, "pack", "--pack-destination", stage);
  const archive = (await readdir(stage)).find((file) => file.endsWith(".tgz"));
  assert(archive, "Missing console archive.");
  const workspace = join(stage, "host");
  await mkdir(workspace);
  for (const file of [
    "auth",
    "console.auth.ts",
    "tsconfig.json",
    "vite.config.ts",
    "pnpm-lock.yaml",
    "scripts/smoke-console.mjs",
    "scripts/sync-workspace-styles.mjs",
  ]) {
    await cp(join(host, file), join(workspace, file), { recursive: true });
  }
  // Keep local credentials and production Worker bindings outside the test build.
  const example = join(host, "examples/cloudflare");
  await cp(join(example, "console.config.ts.example"), join(workspace, "console.config.ts"));
  const worker = await read(join(example, "wrangler.jsonc"));
  await writeFile(
    join(workspace, "wrangler.jsonc"),
    worker.replace('"vars": {', '"vars": { "HOT_UPDATER_CONSOLE_AUTH_MODE": "d1",').replace(
      '"d1_databases": [',
      `"d1_databases": [
    {
      "binding": "AUTH_DB",
      "database_name": "workspace-identity",
      "database_id": "00000000-0000-0000-0000-000000000001",
      "migrations_dir": "auth/migrations"
    },`,
    ),
  );
  manifest.scripts["test:type"] = "tsc --noEmit";
  const upstreamVersion = manifest.dependencies[name];
  manifest.dependencies[name] = "file:../" + archive;
  manifest.dependencies["@hot-updater/server"] = version;
  manifest.devDependencies["@hot-updater/cloudflare"] = version;
  await writeFile(join(workspace, "package.json"), JSON.stringify(manifest, null, 2));
  // The upstream sign-in style patch targets the published package only.
  const policy = await read(join(host, "pnpm-workspace.yaml"));
  await writeFile(
    join(workspace, "pnpm-workspace.yaml"),
    policy
      .split("patchedDependencies:")[0]
      .replaceAll("@" + upstreamVersion + "'", "@" + version + "'"),
  );
  run(workspace, "install", "--no-frozen-lockfile");
  run(workspace, "cf:typegen");
  run(workspace, "test:type");
  run(workspace, "build:cloudflare");
  run(workspace, "exec", "node", "scripts/sync-workspace-styles.mjs");
  run(workspace, "exec", "node", "scripts/smoke-console.mjs", "cloudflare", "--workspace");
  if (destination) {
    const output = resolve(destination);
    await mkdir(output);
    await cp(join(workspace, ".output"), join(output, ".output"), { recursive: true });
    await cp(join(workspace, "pnpm-lock.yaml"), join(output, "pnpm-lock.yaml"));
    console.log("Saved the test build with example bindings in", output);
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}
