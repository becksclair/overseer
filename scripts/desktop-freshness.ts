/**
 * Keeps test calls off an outdated desktop app. Calls that dial into a daemon with an older app
 * never connect, and both voices are billed until they give up.
 *
 * A build is reused while nothing it was made from has changed. Runs started together take turns,
 * so none of them reads a build that another is still writing.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUILT_FROM } from "./build-desktop.ts";

const projectRoot = resolve(import.meta.dir, "..");

const INPUTS = [
  "apps/desktop/{src,assets,native}/**/*",
  "apps/desktop/{package,tsconfig}.json",
  "packages/*/{src,assets,native}/**/*",
  "packages/*/package.json",
  "vendor/*/{src,compatibility,native}/**/*",
  "vendor/*/package.json",
  "scripts/build-desktop.ts",
  "bun.lock",
];

/** Changes whenever something the app is built from does. */
export function desktopSources(root = projectRoot): string {
  const files = INPUTS.flatMap((pattern) =>
    Array.from(new Bun.Glob(pattern).scanSync({ cwd: root })),
  )
    .filter((file) => !/\.test\.tsx?$/u.test(file))
    .toSorted();
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(join(root, file)));
  return hash.digest("hex");
}

function runBuild(root: string) {
  const build = Bun.spawnSync(["bun", "run", "--cwd", "apps/desktop", "build"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!build.success) throw new Error(`Desktop build failed: ${build.stderr.toString()}`);
}

/**
 * Builds the app if it is out of date. With `reuseOnly` it refuses to go on instead. Nothing here
 * yields, so two calls in one process cannot wait for each other's turn.
 */
export function freshDesktop({
  root = projectRoot,
  reuseOnly = false,
  build = runBuild,
}: { root?: string; reuseOnly?: boolean; build?: (root: string) => void } = {}) {
  const stamp = join(root, "apps/desktop/dist", BUILT_FROM);
  const own = join(root, ".overseer");
  mkdirSync(own, { recursive: true });
  // SQLite lets go of its lock when a run dies.
  using turn = new Database(join(own, "desktop-build.lock"));
  turn.run("PRAGMA busy_timeout = 120000");
  turn.run("BEGIN EXCLUSIVE");
  const sources = desktopSources(root);
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === sources) return "reused";
  if (reuseOnly)
    throw new Error(
      "The desktop app is older than its sources, so no call was placed. Leave out --no-build: it only builds when something changed, and runs started together wait for each other.",
    );
  build(root);
  writeFileSync(stamp, sources);
  return "built";
}
