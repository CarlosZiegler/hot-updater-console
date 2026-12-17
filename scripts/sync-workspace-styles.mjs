import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Vite can hash the SSR stylesheet differently. Only the client CSS is public.
const output = process.argv[2] ?? ".output";
const assets = join(output, "public/assets");
const server = join(output, "server/_ssr");
const styles = (await readdir(assets)).filter((file) => /^styles-[\w-]+\.css$/.test(file));
assert.equal(styles.length, 1, "Expected one client stylesheet.");
const routers = (await readdir(server)).filter((file) => /^router-[\w-]+\.mjs$/.test(file));
for (const router of routers) {
  const path = join(server, router);
  const source = await readFile(path, "utf8");
  const synced = source.replaceAll(/"\/assets\/styles-[\w-]+\.css"/g, '"/assets/' + styles[0] + '"');
  if (synced !== source) await writeFile(path, synced);
}
