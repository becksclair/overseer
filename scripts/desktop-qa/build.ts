import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { buildDesktopArtifacts } from "../build-desktop";

const root = resolve(import.meta.dir, "../..");
const output = resolve(root, "dist/desktop-qa");
const appRequire = createRequire(resolve(root, "apps/desktop/package.json"));

function run(argv: string[]) {
  const result = Bun.spawnSync(argv, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(`${argv[0]} exited ${result.exitCode}`);
}

await mkdir(output, { recursive: true });
run(["/usr/bin/ditto", resolve(root, "packages/personas/personas"), resolve(output, "personas")]);
await buildDesktopArtifacts({ outputRoot: resolve(root, "apps/desktop/dist") });
run(["node", resolve(dirname(appRequire.resolve("electron/package.json")), "install.js")]);
const executable = appRequire("electron") as string;
run(["/usr/bin/ditto", resolve(dirname(executable), "../.."), resolve(output, "Electron.app")]);
run([
  "/usr/bin/ditto",
  dirname(appRequire.resolve("playwright-core/package.json")),
  resolve(output, "playwright-core"),
]);
run([
  "/usr/bin/env",
  `PLAYWRIGHT_BROWSERS_PATH=${resolve(output, "media")}`,
  "node",
  resolve(output, "playwright-core/cli.js"),
  "install",
  "ffmpeg",
]);
run([
  "bun",
  "build",
  "--compile",
  "scripts/desktop-qa/fixture.ts",
  "--outfile",
  resolve(output, "control-fixture"),
]);
