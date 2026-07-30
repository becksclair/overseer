import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stageLinuxRelease } from "./stage-linux-release";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "overseer-stage-test-"));
  temporaryPaths.push(root);
  const input = join(root, "input");
  const electronRuntime = join(input, "electron");
  const metadataRoot = join(input, "metadata");
  await mkdir(electronRuntime, { recursive: true });
  await mkdir(metadataRoot, { recursive: true });
  const files = {
    desktopMain: join(input, "main.cjs"),
    preload: join(input, "preload.cjs"),
    rendererHtml: join(input, "renderer.html"),
    rendererBundle: join(input, "desktop-app.js"),
    rendererStyles: join(input, "desktop-app.css"),
    spikeRunner: join(input, "spike-runner.js"),
    audioWorklet: join(input, "gemini-audio-worklet.js"),
    daemonExecutable: join(input, "overseerd"),
  };
  await Promise.all(Object.values(files).map((path) => writeFile(path, `fixture:${path}\n`)));
  await writeFile(join(electronRuntime, "electron"), "electron\n");
  await writeFile(join(electronRuntime, "chrome-sandbox"), "sandbox\n");
  await chmod(join(electronRuntime, "electron"), 0o755);
  const projectMetadata = join(import.meta.dir, "../packaging/linux");
  await Promise.all(
    ["com.heliasar.overseer.desktop", "com.heliasar.overseer.metainfo.xml"].map(async (name) =>
      writeFile(join(metadataRoot, name), await readFile(join(projectMetadata, name))),
    ),
  );
  return { root, electronRuntime, metadataRoot, ...files };
}

describe("stageLinuxRelease", () => {
  test("creates the stable package-root contract with executable entrypoints", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-stage");
    temporaryPaths.push(output);
    await stageLinuxRelease({ ...input, output, version: "0.1.0" });

    expect(
      JSON.parse(await readFile(join(output, "usr/lib/overseer/release.json"), "utf8")),
    ).toEqual({
      schemaVersion: 1,
      appId: "com.heliasar.overseer",
      version: "0.1.0",
      layout: "linux-package-root",
    });
    expect(
      JSON.parse(await readFile(join(output, "usr/lib/overseer/app/package.json"), "utf8")),
    ).toMatchObject({
      version: "0.1.0",
      main: "main.cjs",
      desktopName: "com.heliasar.overseer.desktop",
    });
    expect(await readFile(join(output, "usr/bin/overseer"), "utf8")).toContain(
      "/usr/lib/overseer/electron/electron /usr/lib/overseer/app",
    );
    expect((await stat(join(output, "usr/bin/overseer"))).mode & 0o111).toBe(0o111);
    expect((await stat(join(output, "usr/lib/overseer/overseerd"))).mode & 0o111).toBe(0o111);
    expect(
      (await stat(join(output, "usr/lib/overseer/electron/chrome-sandbox"))).mode & 0o7777,
    ).toBe(0o4755);
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/desktop-app.css"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/spike-runner.js"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/gemini-audio-worklet.js"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/share/applications/com.heliasar.overseer.desktop"), "utf8"),
    ).toContain("Exec=overseer");
  });

  test("rejects invalid versions before replacing an existing output", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-invalid-version");
    temporaryPaths.push(output);
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "sentinel"), "preserve\n");

    await expect(stageLinuxRelease({ ...input, output, version: "latest" })).rejects.toThrow(
      "release version must be SemVer",
    );
    expect(await readFile(join(output, "sentinel"), "utf8")).toBe("preserve\n");
  });

  test("accepts complete SemVer and rejects malformed identifiers", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-semver");
    temporaryPaths.push(output);
    await stageLinuxRelease({ ...input, output, version: "1.0.0-rc.1+build.2" });
    for (const version of ["1.0.0-..", "1.0.0-alpha..1", "1.0.0-01"]) {
      await expect(stageLinuxRelease({ ...input, output, version })).rejects.toThrow(
        "release version must be SemVer",
      );
    }
  });

  test("rejects a symlinked output parent without touching its target", async () => {
    const input = await fixture();
    const external = await mkdtemp(join(tmpdir(), "overseer-stage-external-"));
    temporaryPaths.push(external);
    const sentinel = join(external, "sentinel");
    await writeFile(sentinel, "preserve\n");
    const link = join(import.meta.dir, "../dist/release/test-external-link");
    temporaryPaths.push(link);
    await rm(link, { recursive: true, force: true });
    await symlink(external, link);

    await expect(
      stageLinuxRelease({ ...input, output: join(link, "release"), version: "1.0.0" }),
    ).rejects.toThrow("release output parent cannot be a symlink");
    expect(await readFile(sentinel, "utf8")).toBe("preserve\n");
  });
});
