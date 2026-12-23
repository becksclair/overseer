import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Electron TypeScript artifact boundary", () => {
  test("emits packaging-only CommonJS and sets the audio role before Electron loads", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "overseer-electron-artifact-"));
    try {
      const projectRoot = join(import.meta.dir, "../../..");
      const mainArtifact = join(temporary, "main.cjs");
      const preloadArtifact = join(temporary, "preload.cjs");
      const build = Bun.spawnSync(["bun", "run", "scripts/build-desktop.ts", temporary], {
        cwd: projectRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.success).toBe(true);
      expect((await readFile(join(temporary, "desktop-app.js"), "utf8")).length).toBeGreaterThan(0);
      expect((await readFile(join(temporary, "bubble-app.js"), "utf8")).length).toBeGreaterThan(0);
      for (const name of [
        "owner-face-worker.js",
        "owner-detection-worker.js",
        "head-following-worker.js",
      ]) {
        expect((await readFile(join(temporary, name), "utf8")).length).toBeGreaterThan(0);
      }
      expect((await readFile(preloadArtifact, "utf8")).length).toBeGreaterThan(0);
      expect(
        (await readFile(join(temporary, "bubble-preload.cjs"), "utf8")).length,
      ).toBeGreaterThan(0);
      for (const [source, artifact] of [
        ["overseer-mac-icon.png", "dock-icon.png"],
        ["overseer-trayTemplate.png", "trayTemplate.png"],
        ["overseer-trayTemplate@2x.png", "trayTemplate@2x.png"],
      ] as const) {
        const expected = await readFile(join(projectRoot, "assets/branding", source));
        expect(await readFile(join(temporary, artifact))).toEqual(expected);
      }

      const modules = join(temporary, "modules");
      const electron = join(modules, "electron");
      const observation = join(temporary, "role.txt");
      await mkdir(electron, { recursive: true });
      await writeFile(
        join(electron, "index.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(observation)}, process.env["PULSE_PROP_media.role"] ?? "missing"); throw new Error("electron-load-probe");\n`,
      );
      const probe = Bun.spawnSync(["node", mainArtifact], {
        env: { ...process.env, NODE_PATH: modules },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(probe.exitCode).toBe(1);
      expect(await readFile(observation, "utf8")).toBe("Assistant");
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }, 15_000);
});
