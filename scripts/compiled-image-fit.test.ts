import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DAEMON_COMPILE_FLAGS } from "./build-mac-app.ts";

test("a compiled daemon can load the sharp that Sky CUA installs", async () => {
  const work = mkdtempSync(join(tmpdir(), "overseer-compiled-image-"));
  try {
    const sharp = join(work, "sky-cua/lib/node_modules/sharp");
    mkdirSync(join(sharp, "dist"), { recursive: true });
    writeFileSync(
      join(sharp, "package.json"),
      '{ "name": "sharp", "main": "./dist/index.cjs", "exports": { ".": { "require": "./dist/index.cjs" } } }',
    );
    writeFileSync(
      join(sharp, "dist/index.cjs"),
      "module.exports = () => ({ metadata: async () => ({ width: 8, height: 8 }) });",
    );
    const entry = join(work, "fit.ts");
    const imageFit = resolve(import.meta.dir, "../apps/control/src/image-fit.ts");
    writeFileSync(
      entry,
      `import { fitImage } from ${JSON.stringify(imageFit)};
      const bytes = new Uint8Array(4);
      const fitted = await fitImage({ bytes, mimeType: "image/png", purpose: "attachment" });
      console.log(fitted.skippedReason, fitted.width);`,
    );

    const binary = join(work, "fit");
    const compile = [process.execPath, "build", ...DAEMON_COMPILE_FLAGS, "--outfile", binary];
    const build = Bun.spawnSync([...compile, entry], { stdout: "pipe", stderr: "pipe" });
    expect(build.success, build.stderr.toString()).toBe(true);

    const env = { HOME: work, SKY_CUA_ROOT: join(work, "sky-cua") };
    const run = Bun.spawnSync([binary], { cwd: work, env, stdout: "pipe", stderr: "pipe" });
    expect(run.stdout.toString().trim(), run.stderr.toString()).toBe("already_within_limits 8");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
