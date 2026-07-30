import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSafeFlatpakOutput, createFlatpakBuildPlan } from "./build-flatpak.ts";

const projectRoot = resolve(import.meta.dir, "..");

describe("private Flatpak build", () => {
  test("builds the existing release payload into the stable private application ID", () => {
    const plan = createFlatpakBuildPlan(["--version", "1.2.3"]);
    expect(plan.bundle).toBe(
      resolve(projectRoot, "dist/flatpak/com.heliasar.overseer-1.2.3.flatpak"),
    );
    expect(plan.dependencyStore).toEndWith("/overseer-flatpak/flatpak-user");
    expect(plan.commands[0]).toEqual([
      "bun",
      "run",
      "release:build",
      "--version",
      "1.2.3",
      "--output",
      resolve(projectRoot, "dist/release/flatpak-input"),
    ]);
    expect(plan.commands[1]).toContain("remote-add");
    expect(plan.commands[1]).toContain("--if-not-exists");
    expect(plan.commands[2]).toContain("--install-deps-from=flathub");
    expect(plan.commands[2]).toContain("--disable-rofiles-fuse");
    expect(plan.commands[2]).toContain("--default-branch=stable");
    expect(plan.commands[3]).toContain("com.heliasar.overseer");
  });

  test("rejects missing versions and output paths outside generated Flatpak state", () => {
    expect(() => createFlatpakBuildPlan([])).toThrow("missing required argument: --version");
    expect(() => createFlatpakBuildPlan(["--version", "latest"])).toThrow(
      "Flatpak version must be SemVer",
    );
    expect(() =>
      createFlatpakBuildPlan(["--version", "1.2.3", "--output", "/tmp/overseer.flatpak"]),
    ).toThrow("Flatpak output must be below");
  });

  test("rejects a symlinked output parent without touching its target", async () => {
    const external = await mkdtemp(join(tmpdir(), "overseer-flatpak-output-target-"));
    const link = resolve(projectRoot, "dist/flatpak/test-output-link");
    try {
      await mkdir(resolve(projectRoot, "dist/flatpak"), { recursive: true });
      await writeFile(join(external, "sentinel"), "preserve");
      await symlink(external, link);
      await expect(assertSafeFlatpakOutput(join(link, "bundle.flatpak"))).rejects.toThrow(
        "Flatpak output parent cannot be a symlink",
      );
      expect(await readFile(join(external, "sentinel"), "utf8")).toBe("preserve");
    } finally {
      await rm(link, { force: true });
      await rm(external, { recursive: true, force: true });
    }
  });

  test("treats empty cache overrides as unset and rejects relative stores", () => {
    const previousStore = process.env.FLATPAK_USER_DIR;
    const previousCache = process.env.XDG_CACHE_HOME;
    try {
      process.env.FLATPAK_USER_DIR = "";
      process.env.XDG_CACHE_HOME = "";
      expect(createFlatpakBuildPlan(["--version", "1.2.3"]).dependencyStore).toEndWith(
        "/.cache/overseer-flatpak/flatpak-user",
      );
      process.env.FLATPAK_USER_DIR = "relative/store";
      expect(() => createFlatpakBuildPlan(["--version", "1.2.3"])).toThrow(
        "FLATPAK_USER_DIR must be an absolute path",
      );
    } finally {
      if (previousStore === undefined) delete process.env.FLATPAK_USER_DIR;
      else process.env.FLATPAK_USER_DIR = previousStore;
      if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previousCache;
    }
  });

  test("keeps sandbox authority narrow and foreground lifecycle packaging-owned", async () => {
    const manifest = await readFile(
      resolve(projectRoot, "packaging/flatpak/com.heliasar.overseer.yml"),
      "utf8",
    );
    const launcher = await readFile(
      resolve(projectRoot, "packaging/flatpak/overseer-flatpak"),
      "utf8",
    );
    expect(manifest).toContain("base: org.electronjs.Electron2.BaseApp");
    expect(manifest).toContain("no-debuginfo: true");
    expect(manifest).toContain("--socket=wayland");
    expect(manifest).toContain("--socket=fallback-x11");
    expect(manifest).toContain("--socket=pulseaudio");
    expect(manifest).toContain("--share=network");
    expect(manifest).not.toMatch(/--filesystem=(?:home|host)/);
    expect(manifest).not.toContain("--socket=session-bus");
    expect(manifest).not.toContain("--socket=system-bus");
    expect(launcher).toContain("zypak-wrapper.sh");
    expect(launcher).not.toContain("EWC_NATIVE_PATH");
    expect(launcher).toContain("OVERSEER_DATABASE");
    expect(launcher).toContain('LOCK="$DATA_DIR/foreground.lock"');
    expect(launcher).toContain("OVERSEER_CONTROL_TOKEN");
    expect(launcher).toContain("trap cleanup EXIT");
    expect(launcher).toContain("/health");
    expect(launcher).toContain("--connect-timeout 1 --max-time 1");
    expect(launcher).toContain('kill -"$signal" "$electron_pid"');
  });

  test("terminates an alive daemon that never becomes healthy", async () => {
    const root = await mkdtemp(join(tmpdir(), "overseer-flatpak-launcher-test-"));
    try {
      const appRoot = join(root, "app");
      const binRoot = join(root, "bin");
      const runtimeRoot = join(root, "runtime");
      const dataRoot = join(root, "data");
      await mkdir(join(appRoot, "electron"), { recursive: true });
      await mkdir(binRoot, { recursive: true });
      const launcherSource = await readFile(
        resolve(projectRoot, "packaging/flatpak/overseer-flatpak"),
        "utf8",
      );
      const launcher = join(root, "overseer-flatpak");
      await writeFile(
        launcher,
        launcherSource.replace("APP_ROOT=/app/lib/overseer", `APP_ROOT=${appRoot}`),
      );
      await writeFile(
        join(appRoot, "overseerd"),
        "#!/bin/sh\ntrap 'exit 0' TERM INT HUP\nwhile :; do /bin/sleep 1; done\n",
      );
      await writeFile(join(appRoot, "electron/electron"), "fixture\n");
      await writeFile(join(binRoot, "curl"), "#!/bin/sh\nexit 1\n");
      await writeFile(join(binRoot, "sleep"), "#!/bin/sh\nexit 0\n");
      await writeFile(join(binRoot, "zypak-wrapper.sh"), "#!/bin/sh\nexit 99\n");
      await Promise.all(
        [
          launcher,
          join(appRoot, "overseerd"),
          join(binRoot, "curl"),
          join(binRoot, "sleep"),
          join(binRoot, "zypak-wrapper.sh"),
        ].map((path) => chmod(path, 0o755)),
      );
      const child = Bun.spawn(["/bin/sh", launcher], {
        env: {
          ...process.env,
          OPENAI_API_KEY: "test-only",
          XDG_RUNTIME_DIR: runtimeRoot,
          XDG_DATA_HOME: dataRoot,
          PATH: `${binRoot}:/usr/bin:/bin`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timeout = setTimeout(() => child.kill(), 2_000);
      const exitCode = await child.exited;
      clearTimeout(timeout);
      expect(exitCode).toBe(1);
      expect(await new Response(child.stderr).text()).toContain(
        "foreground daemon failed before readiness",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
