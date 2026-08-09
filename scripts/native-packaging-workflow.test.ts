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
    expect(pkgbuild).toContain("pkgname=overseer");
    expect(pkgbuild).toContain(`pkgver=${packageJson.version}`);
    expect(srcinfo).toContain("pkgname = overseer");
    expect(srcinfo).toContain(`pkgver = ${packageJson.version}`);
    expect(pkgbuild).not.toContain(".service");
    expect(pkgbuild).not.toMatch(/^install=/m);
  });

  test("publishes Arch only after disposable installation and keeps signing host-owned", async () => {
    const workflow = await readFile(join(".gitea/workflows/native-packages.yml"), "utf8");
    const helper = await readFile(join("scripts/build-arch-package.sh"), "utf8");
    expect(workflow).toContain('tags: ["v*"]');
    expect(workflow).toContain("runs-on: saga-build");
    expect(workflow).not.toContain("runs-on: privileged-build");
    expect(workflow).toContain("refs/remotes/origin/main");
    expect(workflow).not.toContain("git fetch --no-tags origin main");
    const dependencyCheckout = workflow.slice(
      workflow.indexOf("- name: Check out pinned private input-region source"),
      workflow.indexOf("- name: Download the pinned private native dependency artifact"),
    );
    expect(dependencyCheckout).toContain("ssh-key: ${{ secrets.PRIVATE_DEPENDENCY_SSH_KEY }}");
    expect(dependencyCheckout).toContain(
      "ssh-known-hosts: ${{ vars.PRIVATE_DEPENDENCY_SSH_KNOWN_HOSTS }}",
    );
    expect(dependencyCheckout).toContain("persist-credentials: false");
    expect(dependencyCheckout).not.toMatch(/^\s+token:/m);
    const credentialFreeInspection = workflow.slice(
      workflow.indexOf(
        "- name: Inspect the pinned private native dependency artifact without credentials",
      ),
      workflow.indexOf("- name: Build and validate the canonical native payload twice"),
    );
    expect(credentialFreeInspection).not.toContain("PACKAGE_TOKEN");
    expect(credentialFreeInspection).toContain('sha256sum "$artifact"');
    expect(credentialFreeInspection).toContain('bun run --cwd "$dependency" inspect:native');
    expect(helper).toContain("pacman -U --noconfirm");
    expect(helper).toContain("ELECTRON_RUN_AS_NODE=1 OVERSEER_CONTROL_TOKEN=package-validation");
    expect(helper).toContain("typeof addon.bootstrapStatus");
    expect(helper).toContain("pacman -Rns --noconfirm overseer");
    expect(helper).toContain("! pacman -Q overseer");
    expect(helper).toContain("pgrep -x overseerd");
    expect(helper).toContain("archive.archlinux.org/repos/");
    expect(helper.indexOf("release:native:validate")).toBeLessThan(
      helper.indexOf('"$runtime" run'),
    );
    expect(workflow).toContain("Stream validated unsigned Arch artifact to Saga publisher");
    expect(workflow.indexOf("scripts/build-arch-package.sh")).toBeLessThan(
      workflow.indexOf("Stream validated unsigned Arch artifact to Saga publisher"),
    );
    expect(workflow).toContain("PACMAN_PUBLISH_HOST_KEY");
    expect(workflow).toContain("PACMAN_PUBLISH_USER");
    expect(workflow).toContain('base64 --decode > "$ssh_dir/key"');
    expect(workflow).toContain('"$PACMAN_PUBLISH_USER@$PACMAN_PUBLISH_HOST"');
    expect(workflow).toMatch(/^\s+"\$PACMAN_PUBLISH_USER@\$PACMAN_PUBLISH_HOST"\s*$/m);
    expect(workflow).not.toContain("PACMAN_PUBLISH_SSH_COMMAND");
    expect(workflow).not.toContain("PACMAN_PUBLISH_KNOWN_HOSTS");
    expect(workflow).not.toContain("ssh-keyscan");
    expect(workflow).not.toContain("bun.sh/install");
    expect(workflow).toContain("951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f");
    expect(workflow).not.toContain("rustup");
    expect(workflow).not.toContain("build:native");
    expect(workflow).not.toContain("static.rust-lang.org");
    expect(workflow).toContain("electron-wayland-clickthrough-native/${EWC_COMMIT}");
    expect(workflow).toContain("electron-wayland-clickthrough.linux-x64-gnu.node");
    expect(workflow).toContain("attestation.artifactSha256");
    expect(workflow).toContain('sha256sum "$artifact"');
    expect(workflow).toContain("node apps/desktop/node_modules/electron/install.js");
    expect(workflow.indexOf("node apps/desktop/node_modules/electron/install.js")).toBeLessThan(
      workflow.indexOf("bun run release:build"),
    );
    expect(workflow).not.toContain("repo-add");
    expect(workflow).not.toContain("publish-pacman-repo.sh");
    expect(workflow).not.toMatch(/gpg[^\n]*ARCH_PACKAGE/);
    expect(workflow).toContain("input-region-release-attestation.json");
    expect(workflow).toContain("input-region artifact identity mismatch");
    expect(workflow).not.toContain("metadata?.publicationReady !== true");
    expect(workflow).toContain('INSPECTION_JSON="$inspection" ATTESTATION_PATH="$attestation"');
    expect(workflow).not.toContain('split("\\n---\\n")');
    expect(workflow).toContain("--clear-groups /usr/bin/overseer -e");
    expect(workflow).toContain("typeof addon.setInputRegion");
    expect(workflow).toContain("apt-get purge -y overseer");
    expect(workflow).toContain("! dpkg-query -W overseer");
    expect(workflow).toMatch(/debian@sha256:[0-9a-f]{64}/);
    expect(workflow).toMatch(/ubuntu@sha256:[0-9a-f]{64}/);
  });

  test("keeps Debian a signed standalone download rather than an APT repository", async () => {
    const workflow = await readFile(join(".gitea/workflows/native-packages.yml"), "utf8");
    const docs = await readFile(join("docs/native-linux-packages.md"), "utf8");
    expect(workflow).toContain("--detach-sign");
    expect(workflow).toContain("overseer-native-provenance.json");
    expect(workflow).toContain("--artifact dist/native/release/overseer-release-key.asc");
    expect(workflow).toContain("--checksum-artifact dist/native/release/overseer-release-key.asc");
    expect(workflow).toContain("overseer-native-provenance.json overseer-release-key.asc; do");
    expect(workflow).toContain("committed Debian public key fingerprint mismatch");
    expect(workflow).toContain("gpg --batch --import dist/native/release/overseer-release-key.asc");
    expect(workflow).toContain(
      'gpg --batch --verify "$readback/existing" "dist/native/release/${name%.asc}"',
    );
    expect(workflow).toContain('gpg --batch --verify "$readback/$name" "$readback/${name%.asc}"');
    expect(workflow).toContain('if [[ "$name" == *.asc && "$name" != overseer-release-key.asc ]]');
    expect(workflow).not.toContain("aptly");
    expect(workflow).not.toContain("reprepro");
    expect(workflow).not.toContain("apt-ftparchive");
    expect(workflow).not.toContain("dpkg-scanpackages");
    expect(workflow).not.toContain("dists/");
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
