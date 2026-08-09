import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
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

  test("proves exact package and service bytes before a release tag exists", async () => {
    const candidate = await readFile(join(".gitea/workflows/native-candidate.yml"), "utf8");
    const helper = await readFile(join("scripts/build-arch-package.sh"), "utf8");
    expect(() => Bun.YAML.parse(candidate)).not.toThrow();
    expect(candidate).toContain("branches: [main]");
    expect(candidate).not.toContain('tags: ["v*"]');
    expect(candidate).toContain("candidate version already has an immutable tag");
    expect(candidate).toContain("persist-credentials: false");
    expect(candidate).toContain("ssh-key: ${{ secrets.PRIVATE_DEPENDENCY_SSH_KEY }}");
    expect(candidate).toContain("ssh-known-hosts: ${{ vars.PRIVATE_DEPENDENCY_SSH_KNOWN_HOSTS }}");
    expect(candidate).toContain("electron-wayland-clickthrough-native/${EWC_COMMIT}");
    expect(candidate).toContain("input-region artifact identity mismatch");
    expect(candidate).toContain('env -u PACKAGE_TOKEN bun run --cwd "$dependency" inspect:native');
    expect(candidate).toContain("Build and compare canonical native payloads");
    expect(candidate).toContain("diff --no-dereference --recursive --brief");
    expect(candidate).toContain("build_arch a & first=$!");
    expect(candidate).toContain("build_arch b & second=$!");
    expect(candidate).toContain("build_debian a & first=$!");
    expect(candidate).toContain("build_debian b & second=$!");
    expect(candidate).toContain("arch_group=$!");
    expect(candidate).toContain("debian_group=$!");
    expect(candidate).toContain("release:saga:build");
    expect(candidate.match(/release:saga:build/g)).toHaveLength(2);
    expect(candidate).toContain("Validate Debian and Ubuntu installed artifacts concurrently");
    expect(candidate).toContain("--clear-groups /usr/bin/overseer -e");
    expect(candidate).toContain("typeof addon.setInputRegion");
    expect(candidate).toContain("apt-get purge -y overseer");
    expect(candidate).toContain('test -z "$(pgrep -x overseerd || true)"');
    expect(candidate).toMatch(/debian@sha256:[0-9a-f]{64}/);
    expect(candidate).toMatch(/ubuntu@sha256:[0-9a-f]{64}/);
    expect(candidate).toContain("test:release-candidate:disposable");
    expect(candidate).toContain('"$PACMAN_PUBLISH_USER@$PACMAN_PUBLISH_HOST" preflight');
    expect(candidate).toContain("secrets.PACMAN_PREFLIGHT_SSH_KEY");
    expect(candidate).not.toContain("secrets.PACMAN_PUBLISH_SSH_KEY");
    expect(candidate).not.toContain("ssh-keyscan");
    expect(candidate).toContain("overseer-release-candidate/${SOURCE_COMMIT}");
    expect(candidate).toContain("release:candidate:write");
    expect(candidate).toContain("release:candidate:verify");
    expect(candidate.match(/--env-identity/g)).toHaveLength(6);
    expect(candidate).toContain("release:candidate:list");
    expect(candidate).toContain("candidate artifact list is empty");
    expect(candidate).not.toContain("done < <(bun run release:candidate:list");
    expect(candidate.indexOf("while IFS= read -r name")).toBeLessThan(
      candidate.indexOf("upload_immutable dist/candidate-release.json candidate-release.json"),
    );
    expect(helper).toContain("pacman -U --noconfirm");
    expect(helper).toContain("ELECTRON_RUN_AS_NODE=1 OVERSEER_CONTROL_TOKEN=package-validation");
    expect(helper).toContain("pacman -Rns --noconfirm overseer");
    expect(helper).toContain("! pacman -Q overseer");
    expect(helper).toContain("pgrep -x overseerd");
    expect(helper).toContain("archive.archlinux.org/repos/");
    expect(helper.indexOf("release:native:validate")).toBeLessThan(
      helper.indexOf('"$runtime" run'),
    );
  });

  test("gates the tag on candidate completion and promotes without rebuilding", async () => {
    const promotion = await readFile(join(".gitea/workflows/native-packages.yml"), "utf8");
    const tagGate = await readFile(join(".gitea/workflows/release-promote.yml"), "utf8");
    expect(() => Bun.YAML.parse(promotion)).not.toThrow();
    expect(() => Bun.YAML.parse(tagGate)).not.toThrow();
    expect(promotion).toContain('tags: ["v*"]');
    expect(promotion).toContain("workflow_dispatch:");
    expect(promotion).toContain("release_tag:");
    expect(promotion).toContain("source_commit:");
    expect(promotion).toContain("release tag/source commit mismatch");
    expect(promotion).toContain("candidate-release.json");
    expect(promotion).toContain("release:candidate:verify");
    expect(promotion).toContain("--no-same-owner --no-same-permissions");
    expect(promotion).toContain(
      "sandbox=dist/candidate/native-root/usr/lib/overseer/electron/chrome-sandbox",
    );
    expect(promotion).toContain('test -f "$sandbox" && test ! -L "$sandbox"');
    expect(promotion).toContain('chmod 4755 "$sandbox"');
    expect(promotion).toContain("candidate artifact list is empty");
    expect(promotion).not.toContain("done < <(bun run release:candidate:list");
    expect(promotion.match(/--env-identity/g)).toHaveLength(3);
    expect(promotion.indexOf("release:candidate:verify")).toBeLessThan(
      promotion.indexOf("Sign the exact standalone Debian candidate bytes"),
    );
    expect(promotion).not.toContain("scripts/build-arch-package.sh");
    expect(promotion).not.toContain("package:debian:build");
    expect(promotion).not.toContain("release:build");
    expect(promotion).not.toContain("release:saga:build");
    expect(promotion).not.toContain("node apps/desktop/node_modules/electron/install.js");
    expect(promotion).toContain('"$PACMAN_PUBLISH_USER@$PACMAN_PUBLISH_HOST" publish');
    expect(promotion).toContain("release:readback:verify");
    expect(promotion).toContain("Verify served Arch bytes, signature, and repository selection");
    expect(promotion).toContain("PACMAN_REPO_SIGNING_FINGERPRINT");
    expect(promotion).toContain('grep -Fx "${VERSION}-${PACKAGE_RELEASE}" "$desc"');
    expect(promotion).not.toContain("repo-add");
    expect(promotion).not.toMatch(/gpg[^\n]*--detach-sign[^\n]*ARCH_PACKAGE/);
    expect(tagGate).toContain("workflow_dispatch:");
    expect(tagGate).toContain("release:candidate:verify");
    expect(tagGate).toContain("--no-same-owner --no-same-permissions");
    expect(tagGate).toContain(
      "sandbox=dist/promotion/native-root/usr/lib/overseer/electron/chrome-sandbox",
    );
    expect(tagGate).toContain('test -f "$sandbox" && test ! -L "$sandbox"');
    expect(tagGate).toContain('chmod 4755 "$sandbox"');
    expect(tagGate).toContain("candidate artifact list is empty");
    expect(tagGate).not.toContain("done < <(bun run release:candidate:list");
    expect(tagGate.match(/--env-identity/g)).toHaveLength(3);
    expect(tagGate.indexOf("release:candidate:verify")).toBeLessThan(
      tagGate.indexOf("Create the one immutable release tag"),
    );
    expect(tagGate).toContain("release tag preflight expected 404");
    expect(tagGate).toContain("/api/v1/repos/${GITHUB_REPOSITORY}/tags");
    expect(tagGate).not.toContain("git tag -f");
    expect(tagGate).not.toContain("git push --force");
  });

  test("keeps Debian a signed standalone download rather than an APT repository", async () => {
    const promotion = await readFile(join(".gitea/workflows/native-packages.yml"), "utf8");
    const candidate = await readFile(join(".gitea/workflows/native-candidate.yml"), "utf8");
    const docs = await readFile(join("docs/native-linux-packages.md"), "utf8");
    expect(promotion).toContain("--detach-sign");
    expect(promotion).toContain("overseer-native-provenance.json");
    expect(promotion).toContain("committed Debian public key fingerprint mismatch");
    expect(promotion).toContain("release:readback:verify");
    expect(candidate).toContain('--checksum-artifact "$artifacts/$deb_name"');
    expect(candidate).toContain('--checksum-artifact "$artifacts/overseer-release-key.asc"');
    for (const workflow of [candidate, promotion]) {
      expect(workflow).not.toContain("aptly");
      expect(workflow).not.toContain("reprepro");
      expect(workflow).not.toContain("apt-ftparchive");
      expect(workflow).not.toContain("dpkg-scanpackages");
      expect(workflow).not.toContain("dists/");
    }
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
