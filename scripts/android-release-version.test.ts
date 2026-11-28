import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import projectPackage from "../package.json";
import {
  resolveAndroidReleaseIdentity,
  verifyAndroidReleaseSource,
} from "./android-release-version";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function versionCode(version: string): number {
  return resolveAndroidReleaseIdentity(`v${version}`, COMMIT, version).versionCode;
}

describe("Android immutable release version", () => {
  test("derives stable artifact metadata from the strict repository version", () => {
    expect(resolveAndroidReleaseIdentity("v0.1.8", COMMIT, "0.1.8")).toEqual({
      releaseTag: "v0.1.8",
      sourceCommit: COMMIT,
      versionName: "0.1.8",
      versionCode: 1009,
    });
    expect(resolveAndroidReleaseIdentity(`v${projectPackage.version}`, COMMIT).versionName).toBe(
      projectPackage.version,
    );
  });

  test("keeps version codes injective and ordered at component boundaries", () => {
    expect(versionCode("0.0.0")).toBe(1);
    expect(versionCode("0.0.999")).toBeLessThan(versionCode("0.1.0"));
    expect(versionCode("0.999.999")).toBeLessThan(versionCode("1.0.0"));
    expect(versionCode("2099.999.999")).toBe(2_100_000_000);
    expect(new Set([versionCode("0.1.8"), versionCode("0.1.9"), versionCode("0.2.0")]).size).toBe(
      3,
    );
  });

  test("rejects missing, malformed, mismatched, and colliding identities", () => {
    expect(() => resolveAndroidReleaseIdentity(undefined, COMMIT, "0.1.8")).toThrow(
      "release tag is required",
    );
    expect(() => resolveAndroidReleaseIdentity("v0.1.8", undefined, "0.1.8")).toThrow(
      "source commit is required",
    );
    for (const tag of ["0.1.8", "v00.1.8", "v0.1.8-rc.1", "v0.1.8+build", "v0.1.8 "])
      expect(() => resolveAndroidReleaseIdentity(tag, COMMIT, "0.1.8")).toThrow(
        "release tag must be strict vX.Y.Z",
      );
    expect(() => resolveAndroidReleaseIdentity("v0.1.8", COMMIT.toUpperCase(), "0.1.8")).toThrow(
      "source commit must be 40 lowercase hexadecimal characters",
    );
    expect(() => resolveAndroidReleaseIdentity("v0.1.9", COMMIT, "0.1.8")).toThrow(
      "release tag must match package.json version",
    );
    expect(() => resolveAndroidReleaseIdentity("v0.1.1000", COMMIT, "0.1.1000")).toThrow(
      "component limits",
    );
    expect(() => resolveAndroidReleaseIdentity("v2100.0.0", COMMIT, "2100.0.0")).toThrow(
      "component limits",
    );
  });

  test("rejects reused source identity and dirty release inputs", () => {
    const identity = resolveAndroidReleaseIdentity("v0.1.8", COMMIT, "0.1.8");
    const other = "89abcdef0123456789abcdef0123456789abcdef";
    expect(() =>
      verifyAndroidReleaseSource(identity, { headCommit: other, tagCommit: COMMIT, dirty: false }),
    ).toThrow("exact checked-out commit");
    expect(() =>
      verifyAndroidReleaseSource(identity, { headCommit: COMMIT, tagCommit: other, dirty: false }),
    ).toThrow("release tag must resolve");
    expect(() =>
      verifyAndroidReleaseSource(identity, { headCommit: COMMIT, tagCommit: COMMIT, dirty: true }),
    ).toThrow("checkout must be clean");
    expect(() =>
      verifyAndroidReleaseSource(identity, { headCommit: COMMIT, tagCommit: COMMIT, dirty: false }),
    ).not.toThrow();
  });

  test("wires only the release variant to validated metadata", async () => {
    const android = join(import.meta.dir, "../apps/android/android");
    const gradle = await readFile(join(android, "release.gradle"), "utf8");
    for (const module of ["app", "wear"]) {
      const script = await readFile(join(android, module, "build.gradle"), "utf8");
      expect(script).toContain('apply from: rootProject.file("release.gradle")');
      expect(script).toContain('applicationId "com.heliasar.overseer"');
      expect(script).toContain("versionCode 1");
      expect(script).toContain('versionName "1.0"');
    }
    expect(gradle).toContain('selector().withBuildType("release")');
    expect(gradle).toContain("output.versionCode.set(releaseIdentity.map { it.versionCode })");
    expect(gradle).toContain("output.versionName.set(releaseIdentity.map { it.versionName })");
    expect(gradle).toContain('task.name == "preReleaseBuild"');
    expect(gradle).toContain("OVERSEER_ANDROID_SIGNING_PROPERTIES");
    expect(gradle).toContain("releaseTaskRequested && signingPropertiesPath");
    expect(gradle).toContain("signingConfig signingConfigs.release");
    expect(gradle).toContain("validateAndroidReleaseSigning");
  });

  test("keeps Debug side by side without changing the Release identity", async () => {
    const [gradle, manifest, acceptance, mise] = await Promise.all([
      readFile(join(import.meta.dir, "../apps/android/android/app/build.gradle"), "utf8"),
      readFile(
        join(import.meta.dir, "../apps/android/android/app/src/main/AndroidManifest.xml"),
        "utf8",
      ),
      readFile(join(import.meta.dir, "./android-acceptance-enrollment.ts"), "utf8"),
      readFile(join(import.meta.dir, "../mise.toml"), "utf8"),
    ]);
    expect(gradle).toContain('applicationId "com.heliasar.overseer"');
    expect(gradle).toContain('applicationIdSuffix ".dev"');
    expect(gradle).toContain('resValue "string", "app_name", "Overseer Dev"');
    expect(gradle).toContain('resValue "string", "title_activity_main", "Overseer Dev"');
    expect(gradle).toContain('resValue "string", "package_name", "com.heliasar.overseer.dev"');
    expect(gradle).toContain('resValue "string", "custom_url_scheme", "com.heliasar.overseer.dev"');
    expect(manifest).toContain('android:authorities="${applicationId}.fileprovider"');
    expect(acceptance).toContain(
      'export const ANDROID_DEBUG_APPLICATION_ID = "com.heliasar.overseer.dev"',
    );
    expect(acceptance).toContain(
      "`${ANDROID_DEBUG_APPLICATION_ID}/com.heliasar.overseer.MainActivity`",
    );
    expect(mise).toContain("com.heliasar.overseer.dev/com.heliasar.overseer.MainActivity");
  });
});
