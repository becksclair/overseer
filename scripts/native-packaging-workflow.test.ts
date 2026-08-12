import { describe, expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");

describe("native package release workflow", () => {
  test("keeps one package identity aligned across project and Arch metadata", async () => {
    const packageJson = JSON.parse(await readFile(join("package.json"), "utf8")) as {
      version: string;
    };
    const pkgbuild = await readFile(join("packaging/arch/PKGBUILD"), "utf8");
    const srcinfo = await readFile(join("packaging/arch/.SRCINFO"), "utf8");
    expect(pkgbuild.match(/^pkgname=(.+)$/m)?.[1]).toBe("overseer");
    expect(pkgbuild.match(/^pkgver=(.+)$/gm)).toEqual([`pkgver=${packageJson.version}`]);
    expect(srcinfo.match(/^pkgname = (.+)$/m)?.[1]).toBe("overseer");
    expect(srcinfo.match(/^\tpkgver = (.+)$/gm)).toEqual([`\tpkgver = ${packageJson.version}`]);
    expect(pkgbuild).not.toContain(".service");
    expect(pkgbuild).not.toMatch(/^install=/m);
  });

  test("keeps the native wrappers direct and independently verifiable", async () => {
    const helper = await readFile(join("scripts/build-arch-package.sh"), "utf8");
    const debianBuilder = await readFile(join("scripts/build-debian-package.ts"), "utf8");
    const scripts = (
      JSON.parse(await readFile(join("package.json"), "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts;

    expect(scripts["release:build"]).toBe("bun run scripts/stage-linux-release.ts");
    expect(scripts["release:native:validate"]).toBe(
      "bun run scripts/validate-native-package-root.ts",
    );
    expect(scripts["package:arch:build"]).toBe("scripts/build-arch-package.sh");
    expect(scripts["package:debian:build"]).toBe("bun run scripts/build-debian-package.ts");
    expect(Object.keys(scripts).some((name) => name.includes("candidate"))).toBe(false);
    expect(Object.keys(scripts).some((name) => name.includes("promote"))).toBe(false);

    expect(helper).toContain("pacman -U --noconfirm");
    expect(helper).toContain("ELECTRON_RUN_AS_NODE=1 OVERSEER_CONTROL_TOKEN=package-validation");
    expect(helper).toContain("pacman -Rns --noconfirm overseer");
    expect(helper).toContain("! pacman -Q overseer");
    expect(helper).toContain("pgrep -x overseerd");
    expect(helper).toContain("archive.archlinux.org/repos/");
    expect(helper.indexOf("release:native:validate")).toBeLessThan(
      helper.indexOf('"$runtime" run'),
    );
    expect(debianBuilder).toContain("validateNativePackageRoot(releaseRoot, identity)");
    expect(debianBuilder).toContain("Debian package output must be below");
    expect(debianBuilder).toContain('"dpkg-deb"');
    expect(debianBuilder).toContain('"--root-owner-group"');
    expect(debianBuilder).not.toContain("publish");
    expect(debianBuilder).not.toContain("gpg");
  });

  test("keeps installation consumer-owned without distribution ceremony", async () => {
    const docs = await readFile(join("docs/native-linux-packages.md"), "utf8");
    const workflows = await readdir(join(".gitea/workflows"));

    expect(workflows).not.toContain("native-candidate.yml");
    expect(workflows).not.toContain("native-packages.yml");
    expect(workflows).not.toContain("release-promote.yml");
    expect(workflows).toContain("artifact-producer.yml");
    expect(workflows).toContain("artifact-deploy.yml");
    expect(docs).toContain("build the application directly");
    expect(docs).toContain("consumer evidence, not packaging metadata");
    expect(docs).toContain("There is no APT repository");
    expect(docs).toContain("sudo apt install ./overseer_");
    const control = await readFile(join("packaging/debian/control.in"), "utf8");
    expect(control).toContain("libudev1");
    expect(control).toContain("libgcc-s1");
  });
});

function join(path: string): string {
  return resolve(projectRoot, path);
}
