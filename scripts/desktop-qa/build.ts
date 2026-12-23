import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { createAnalysisCompanionFixtureState } from "../../packages/ui/src/analysis-companion-fixtures.ts";
import { buildDesktopArtifacts } from "../build-desktop";

const root = resolve(import.meta.dir, "../..");
const output = resolve(root, "dist/desktop-qa");
const appRequire = createRequire(resolve(root, "apps/desktop/package.json"));

function run(argv: string[]) {
  const result = Bun.spawnSync(argv, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(`${argv[0]} exited ${result.exitCode}`);
}

async function copyTree(source: string, destination: string) {
  if (process.platform === "darwin") {
    run(["/usr/bin/ditto", source, destination]);
    return;
  }
  await rm(destination, { recursive: true, force: true });
  run(["cp", "-a", source, destination]);
}

async function stageLinuxFfmpegWrapper(playwrightCoreDir: string) {
  const manifest = JSON.parse(
    await readFile(resolve(playwrightCoreDir, "browsers.json"), "utf8"),
  ) as { browsers: Array<{ name: string; revision: string }> };
  const revision = manifest.browsers.find((entry) => entry.name === "ffmpeg")?.revision;
  if (!revision) throw new Error("Could not find ffmpeg revision in playwright-core browsers.json");
  const dir = resolve(output, "media", `ffmpeg-${revision}`);
  await mkdir(dir, { recursive: true });
  const wrapper = resolve(dir, "ffmpeg-linux");
  await writeFile(wrapper, '#!/bin/sh\nexec /usr/bin/ffmpeg "$@"\n', "utf8");
  await chmod(wrapper, 0o755);
  await writeFile(resolve(dir, "INSTALLATION_COMPLETE"), "", "utf8");
}

await mkdir(output, { recursive: true });
const companion = createAnalysisCompanionFixtureState();
await writeFile(
  resolve(output, "analysis-fixtures.json"),
  JSON.stringify(
    companion.get().timeline.map((turn) => companion.select(turn.turnId, "inspector")),
  ),
);
await copyTree(resolve(root, "packages/personas/personas"), resolve(output, "personas"));
await buildDesktopArtifacts({ outputRoot: resolve(root, "apps/desktop/dist") });
run([
  "bun",
  "build",
  "apps/desktop/src/owner-overlay-qa.ts",
  "--target=browser",
  "--format=iife",
  "--outfile",
  resolve(output, "admin.js"),
]);
run([
  "bun",
  "build",
  "scripts/camera-sim/enroll.mjs",
  "--target=browser",
  "--format=iife",
  "--outfile",
  resolve(output, "sim-enroll.js"),
]);
for (const model of ["face_landmarker.task", "face_recognition_sface_2021dec.onnx"]) {
  const source = resolve(process.env.HOME!, ".overseer/models", model);
  if (existsSync(source)) await copyFile(source, resolve(output, model));
}
run(["node", resolve(dirname(appRequire.resolve("electron/package.json")), "install.js")]);
const executable = appRequire("electron") as string;
const playwrightCoreDir = dirname(appRequire.resolve("playwright-core/package.json"));
await copyTree(playwrightCoreDir, resolve(output, "playwright-core"));
if (process.platform === "darwin") {
  await copyTree(resolve(dirname(executable), "../.."), resolve(output, "Electron.app"));
  run([
    "/usr/bin/env",
    `PLAYWRIGHT_BROWSERS_PATH=${resolve(output, "media")}`,
    "node",
    resolve(output, "playwright-core/cli.js"),
    "install",
    "ffmpeg",
  ]);
} else {
  await copyTree(dirname(executable), resolve(output, "electron"));
  const ewcNative = resolve(
    root,
    "apps/desktop/dist/electron-wayland-clickthrough.linux-x64-gnu.node",
  );
  if (existsSync(ewcNative)) {
    await copyFile(
      ewcNative,
      resolve(output, "electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node"),
    );
  }
  const bunBinary = resolve(output, "bun");
  await copyFile(await realpath(process.execPath), bunBinary);
  await chmod(bunBinary, 0o755);
  await stageLinuxFfmpegWrapper(playwrightCoreDir);
}
run([
  "bun",
  "build",
  "--compile",
  "scripts/desktop-qa/fixture.ts",
  "--outfile",
  resolve(output, "control-fixture"),
]);
