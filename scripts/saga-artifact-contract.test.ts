import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireRealDirectoryChain } from "./package-saga-artifact.ts";

const root = join(import.meta.dir, "..");

describe("Saga artifact release contract", () => {
  test("rejects redirected artifact output directories", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "overseer-saga-output-"));
    try {
      await mkdir(join(temporary, "outside"));
      await symlink(join(temporary, "outside"), join(temporary, "dist"));
      await expect(
        requireRealDirectoryChain(temporary, join(temporary, "dist/saga")),
      ).rejects.toThrow("real directory");
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  test("validates strict deterministic archive fixtures", () => {
    const result = Bun.spawnSync(["python3", "scripts/tests/test_validate_saga_artifact.py"], {
      cwd: root,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.success).toBe(true);
    expect(result.stderr.toString()).toContain("OK");
  });

  test("keeps publication and scoped deployment as separate immutable workflows", async () => {
    const producer = await readFile(join(root, ".gitea/workflows/artifact-producer.yml"), "utf8");
    const deploy = await readFile(join(root, ".gitea/workflows/artifact-deploy.yml"), "utf8");

    expect(producer).toContain('tags: ["v*"]');
    const packager = await readFile(join(root, "scripts/package-saga-artifact.ts"), "utf8");
    expect(packager).toContain('Bun.version !== "1.3.14"');
    expect(producer).toContain("release tag must be strict vX.Y.Z");
    expect(producer).toContain('archive_name="overseer-linux-amd64-${source_commit}.tar.gz"');
    expect(producer).toContain("dist/saga/repro-a/$ARCHIVE_NAME");
    expect(producer).toContain("dist/saga/repro-b/$ARCHIVE_NAME");
    expect(producer).toContain(
      'cmp -- "dist/saga/repro-a/$ARCHIVE_NAME" "dist/saga/repro-b/$ARCHIVE_NAME"',
    );
    expect(producer).toContain('for artifact in "$ARCHIVE_NAME" "$ARCHIVE_NAME.sha256"');
    expect(producer).toContain('cmp -- "$artifact" "$readback/$artifact"');
    expect(producer).toContain('"event_type":"artifact-release"');

    const dispatch = deploy
      .split("  workflow_dispatch:\n", 2)[1]!
      .split("\n\nconcurrency:\n", 1)[0]!;
    expect(
      [...dispatch.matchAll(/^      ([a-z0-9_]+):$/gm)].map((match) => match[1]).toSorted(),
    ).toEqual(["archive_sha256", "release_tag", "source_commit"]);
    expect(deploy).toContain("cancel-in-progress: false");
    expect(deploy).toContain('filename="overseer-linux-amd64-${commit}.tar.gz"');
    expect(deploy).toContain("dispatch artifact URL identity mismatch");
    expect(deploy).toContain("release tag does not identify source commit");
    expect(deploy).toContain(
      'git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"',
    );
    expect(deploy).toContain("release commit is not on main");
    expect(deploy).toContain("release tag/project version mismatch");
    expect(deploy).toContain("python3 scripts/deploy-saga-artifact.py");
    expect(deploy).toContain("--activate");
    expect(deploy).not.toContain("systemctl");
    expect(deploy).not.toContain("saga-ingress");

    const deployScript = await readFile(join(root, "scripts/deploy-saga-artifact.py"), "utf8");
    const acceptance = await readFile(
      join(root, "scripts/accept-installed-saga-service.py"),
      "utf8",
    );
    expect(deployScript).toContain('activation = "activation_controller_unavailable"');
    expect(deployScript).toContain("saga-overseer-activate.yml");
    expect(deployScript).toContain("overseer_activation_binary_sha256");
    expect(deployScript).toContain('"runtime_health": runtime_health');
    expect(acceptance).toContain('"activation": "activation_controller_unavailable"');
    expect(acceptance).toContain("installed runtime tree differs from the exact artifact contract");
  });
});
