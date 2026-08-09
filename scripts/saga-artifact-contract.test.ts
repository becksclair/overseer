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
    const publish = producer.split("  publish:\n", 2)[1]!;

    expect(producer).toContain('tags: ["v*"]');
    expect(producer).toContain("workflow_dispatch:");
    expect(producer).toContain("github.event_name == 'workflow_dispatch'");
    expect(producer).toContain("if: github.event_name != 'workflow_dispatch'");
    expect(producer).toContain("release tag/source commit mismatch");
    const packager = await readFile(join(root, "scripts/package-saga-artifact.ts"), "utf8");
    expect(packager).toContain('Bun.version !== "1.3.14"');
    expect(producer).toContain("release tag must be strict vX.Y.Z");
    expect(producer).toContain("TMPDIR: /dev/shm");
    expect(producer).toContain('test -d "$TMPDIR" && test -w "$TMPDIR"');
    expect(producer).not.toContain("release:saga:build");
    expect(publish).toContain("git merge-base --is-ancestor");
    expect(publish).toContain("generic/overseer-release-candidate/${source_commit}");
    expect(publish).toContain("candidate-release.json");
    expect(publish).toContain('readCandidate("dist/saga/candidate/candidate-release.json")');
    expect(publish).toContain("candidate?.schemaVersion !== 1");
    expect(publish).toContain("candidate?.sourceCommit !== sourceCommit");
    expect(publish).toContain("candidate?.releaseTag !== releaseTag");
    expect(publish).toContain("candidate?.version !== version");
    expect(publish).toContain(
      'candidate.requiredValidations.includes("saga-service-reproducible")',
    );
    expect(publish).toContain('"saga-service-reproducible"');
    expect(publish).toContain("CANDIDATE_SERVICE_SHA256");
    expect(publish).toContain("CANDIDATE_SIDECAR_SHA256");
    expect(publish).toContain(
      'printf \'%s  %s\\n\' "$CANDIDATE_SERVICE_SHA256" "$SERVICE_ARCHIVE"',
    );
    expect(publish).toContain('sha256sum -c "$SERVICE_SIDECAR"');
    expect(publish).toContain("generic/overseer/${SOURCE_COMMIT}");
    expect(publish).toContain('cmp -- "dist/saga/candidate/$artifact" "$readback/existing"');
    expect(publish).toContain('cmp -- "dist/saga/candidate/$artifact" "$readback/$artifact"');
    expect(publish).not.toContain("release:saga:build");
    expect(publish).not.toContain(
      'PUT \\\n                -H "Authorization: token $PACKAGE_TOKEN" --upload-file "dist/saga/candidate/candidate-release.json"',
    );
    expect(producer).toContain("PACKAGE_TOKEN");
    expect(producer).toContain("actions: write");
    expect(producer).toContain("/actions/workflows/artifact-deploy.yml/dispatches");
    expect(producer).not.toContain('"event_type":"artifact-release"');

    const dispatch = deploy
      .split("  workflow_dispatch:\n", 2)[1]!
      .split("\n\nconcurrency:\n", 1)[0]!;
    expect(
      [...dispatch.matchAll(/^      ([a-z0-9_]+):$/gm)].map((match) => match[1]).toSorted(),
    ).toEqual(["archive_sha256", "release_tag", "source_commit"]);
    expect(deploy).toContain("cancel-in-progress: false");
    expect(deploy).toContain("runs-on: saga-deploy");
    expect(deploy).toContain("contents: none");
    expect(deploy).toContain("SAGA_DEPLOY_SSH_KEY");
    expect(deploy).toContain('"submit ${SOURCE_COMMIT} sha256:${ARCHIVE_SHA256}"');
    expect(deploy).toContain('"status ${job_id}"');
    expect(deploy).toContain("^overseer-[0-9a-f]{12}-[0-9a-f]{8}$");
    expect(deploy).not.toContain("artifact_url");
    expect(deploy).not.toContain("actions/checkout");
    expect(deploy).not.toContain("systemctl");
    expect(deploy).not.toContain("saga-ingress");
    expect(deploy).not.toContain("deploy-saga-artifact.py");
    expect(deploy).not.toContain("saga-overseer-activate.yml");
  });
});
