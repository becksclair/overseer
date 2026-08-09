import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  assertCleanInputRegionDependency,
  INPUT_REGION_DEPENDENCY_COMMIT,
  stageLinuxRelease,
} from "./stage-linux-release";
import { validateNativePackageRoot } from "./native-package-contract.ts";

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
  const personasRoot = join(input, "personas");
  await mkdir(electronRuntime, { recursive: true });
  await mkdir(metadataRoot, { recursive: true });
  for (const id of ["base", "sky"]) {
    const personaRoot = join(personasRoot, id);
    await mkdir(personaRoot, { recursive: true });
    await writeFile(join(personaRoot, "persona.json"), `{"id":"${id}"}\n`);
    await writeFile(join(personaRoot, "live.md"), `${id} live\n`);
    await writeFile(join(personaRoot, "operator.md"), `${id} operator\n`);
  }
  const files = {
    desktopMain: join(input, "main.cjs"),
    preload: join(input, "preload.cjs"),
    bubblePreload: join(input, "bubble-preload.cjs"),
    rendererHtml: join(input, "renderer.html"),
    bubbleHtml: join(input, "bubble.html"),
    rendererBundle: join(input, "desktop-app.js"),
    rendererStyles: join(input, "desktop-app.css"),
    rendererShellBundle: join(input, "desktop-shell.js"),
    rendererShellStyles: join(input, "desktop-shell.css"),
    bubbleBundle: join(input, "bubble-app.js"),
    bubbleStyles: join(input, "bubble-app.css"),
    spikeRunner: join(input, "spike-runner.js"),
    audioWorklet: join(input, "gemini-audio-worklet.js"),
    appIcon: join(input, "app-icon.png"),
    daemonExecutable: join(input, "overseerd"),
    inputRegionNative: join(input, "electron-wayland-clickthrough.linux-x64-gnu.node"),
  };
  await Promise.all(Object.values(files).map((path) => writeFile(path, `fixture:${path}\n`)));
  await writeFile(join(electronRuntime, "electron"), "electron\n");
  await writeFile(join(electronRuntime, "chrome-sandbox"), "sandbox\n");
  await chmod(join(electronRuntime, "electron"), 0o755);
  const projectMetadata = join(import.meta.dir, "../packaging/linux");
  await Promise.all(
    ["com.heliasar.overseer.desktop", "com.heliasar.overseer.metainfo.xml", "LICENSE"].map(
      async (name) =>
        writeFile(join(metadataRoot, name), await readFile(join(projectMetadata, name))),
    ),
  );
  const inputRegionInspection = {
    dependencyCommit: INPUT_REGION_DEPENDENCY_COMMIT,
    artifactSha256: createHash("sha256")
      .update(await readFile(files.inputRegionNative))
      .digest("hex"),
    electronVersion: "42.3.0" as const,
    producerMinimumGlibc: null,
    producerPublicationReady: false as const,
    highestObservedGlibcVersion: "2.34",
  };
  return { root, electronRuntime, metadataRoot, personasRoot, inputRegionInspection, ...files };
}

describe("stageLinuxRelease", () => {
  test("keeps the vendored package identity aligned with the pinned dependency commit", async () => {
    const vendoredPackage = JSON.parse(
      await readFile(
        join(import.meta.dir, "../vendor/electron-wayland-clickthrough/package.json"),
        "utf8",
      ),
    ) as { version?: string };

    expect(vendoredPackage.version).toBe(
      `0.0.0-private+${INPUT_REGION_DEPENDENCY_COMMIT.slice(0, 7)}`,
    );
  });

  test("rejects dirty input-region dependency provenance", () => {
    expect(() => assertCleanInputRegionDependency("")).not.toThrow();
    expect(() =>
      assertCleanInputRegionDependency(" M scripts/inspect-native-artifact.ts\n"),
    ).toThrow("input-region dependency checkout must be clean");
    expect(() => assertCleanInputRegionDependency("?? untracked-input.ts\n")).toThrow(
      "input-region dependency checkout must be clean",
    );
  });
  test("creates the stable package-root contract with executable entrypoints", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-stage");
    temporaryPaths.push(output);
    const nativeRelease = {
      version: "0.1.0",
      releaseTag: "v0.1.0",
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      packageRelease: 1,
    };
    const inputRegionReleaseAttestation = {
      schemaVersion: 1 as const,
      ...input.inputRegionInspection,
      minimumPackageGlibc: "2.36",
      consumerValidated: true as const,
      evidence: ["test-runtime-evidence"],
    };
    await stageLinuxRelease({
      ...input,
      inputRegionReleaseAttestation,
      output,
      version: "0.1.0",
      nativeRelease,
    });

    expect((await stat(output)).mode & 0o7777).toBe(0o755);
    expect(
      JSON.parse(await readFile(join(output, "usr/lib/overseer/release.json"), "utf8")),
    ).toMatchObject({
      schemaVersion: 2,
      appId: "com.heliasar.overseer",
      version: "0.1.0",
      layout: "linux-package-root",
      inputRegions: {
        dependencyCommit: "b3f34aa29b0cb2323c135792ccd2117b7405b86f",
        artifactSha256: input.inputRegionInspection.artifactSha256,
        electronVersion: "42.3.0",
        producerMinimumGlibc: null,
        producerPublicationReady: false,
        highestObservedGlibcVersion: "2.34",
        releaseAttestation: inputRegionReleaseAttestation,
      },
      nativePackage: nativeRelease,
    });
    expect(
      JSON.parse(await readFile(join(output, "usr/lib/overseer/app/package.json"), "utf8")),
    ).toMatchObject({
      version: "0.1.0",
      main: "main.cjs",
      desktopName: "com.heliasar.overseer.desktop",
    });
    const launcher = await readFile(join(output, "usr/bin/overseer"), "utf8");
    expect(launcher).toContain("/usr/lib/overseer/electron/overseer");
    expect(launcher).not.toContain("/usr/lib/overseer/app");
    expect(launcher).toContain("OVERSEER_CONTROL_TOKEN");
    expect(launcher).toContain("OVERSEER_RUNTIME_ENVIRONMENT=production");
    expect((await stat(join(output, "usr/bin/overseer"))).mode & 0o111).toBe(0o111);
    expect(await readlink(join(output, "usr/bin/overseerd"))).toBe("../lib/overseer/overseerd");
    expect((await stat(join(output, "usr/lib/overseer/overseerd"))).mode & 0o111).toBe(0o111);
    expect((await stat(join(output, "usr/lib/overseer/electron/overseer"))).mode & 0o111).toBe(
      0o111,
    );
    expect(
      (await lstat(join(output, "usr/lib/overseer/electron/resources/app"))).isSymbolicLink(),
    ).toBe(true);
    expect(await readlink(join(output, "usr/lib/overseer/electron/resources/app"))).toBe(
      "../../app",
    );
    expect(await readFile(join(output, "usr/lib/overseer/personas/sky/operator.md"), "utf8")).toBe(
      "sky operator\n",
    );
    expect(
      (await stat(join(output, "usr/lib/overseer/electron/chrome-sandbox"))).mode & 0o7777,
    ).toBe(0o4755);
    expect(
      await readFile(
        join(
          output,
          "usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node",
        ),
        "utf8",
      ),
    ).toContain("fixture:");
    await expect(validateNativePackageRoot(output, nativeRelease)).resolves.toMatchObject(
      nativeRelease,
    );
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/desktop-app.css"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/desktop-shell.js"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/desktop-shell.css"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/bubble-app.css"), "utf8"),
    ).toContain("fixture:");
    expect(await readFile(join(output, "usr/lib/overseer/app/bubble.html"), "utf8")).toContain(
      "fixture:",
    );
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/spike-runner.js"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/gemini-audio-worklet.js"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/lib/overseer/app/dist/app-icon.png"), "utf8"),
    ).toContain("fixture:");
    expect(
      await readFile(
        join(output, "usr/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png"),
        "utf8",
      ),
    ).toContain("fixture:");
    expect(
      await readFile(join(output, "usr/share/applications/com.heliasar.overseer.desktop"), "utf8"),
    ).toContain("Exec=overseer");
  });

  test("rejects native bytes that do not match the inspection", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-stage-mismatched-native");
    temporaryPaths.push(output);
    await writeFile(input.inputRegionNative, "different native bytes\n");
    await expect(stageLinuxRelease({ ...input, output, version: "0.1.0" })).rejects.toThrow(
      "input-region inspection does not match the native artifact bytes",
    );
  });

  test("rejects an inspection from a different dependency commit", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-stage-mismatched-commit");
    temporaryPaths.push(output);
    await expect(
      stageLinuxRelease({
        ...input,
        inputRegionInspection: {
          ...input.inputRegionInspection,
          dependencyCommit: "0000000000000000000000000000000000000000",
        },
        output,
        version: "0.1.0",
      }),
    ).rejects.toThrow(
      "input-region inspection dependency commit does not match the consumer snapshot",
    );
  });

  test("rejects stale dependency metadata for a different Electron runtime", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-stage-stale-electron");
    temporaryPaths.push(output);
    await expect(
      stageLinuxRelease({
        ...input,
        inputRegionInspection: {
          ...input.inputRegionInspection,
          electronVersion: "42.1.0" as "42.3.0",
        },
        output,
        version: "0.1.0",
      }),
    ).rejects.toThrow("input-region inspection compatibility metadata is invalid");
  });

  test("rejects native publication without the exact consumer attestation", async () => {
    const input = await fixture();
    const output = join(import.meta.dir, "../dist/release/test-stage-unready-native");
    temporaryPaths.push(output);
    await expect(
      stageLinuxRelease({
        ...input,
        output,
        version: "0.1.0",
        nativeRelease: {
          version: "0.1.0",
          releaseTag: "v0.1.0",
          sourceCommit: "0123456789abcdef0123456789abcdef01234567",
          packageRelease: 1,
        },
      }),
    ).rejects.toThrow("native release requires an input-region consumer attestation");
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
