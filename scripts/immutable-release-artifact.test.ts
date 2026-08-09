import { describe, expect, test } from "bun:test";
import {
  classifyImmutableReleaseArtifact,
  verifyImmutableReleaseReadback,
} from "./release-candidate-contract.ts";
import { runDisposableImmutableReleaseTest } from "./disposable-immutable-release-test.ts";

describe("immutable release artifact contract", () => {
  test("classifies the armored public key as byte immutable and signatures by exact target", () => {
    expect(classifyImmutableReleaseArtifact("overseer-release-key.asc")).toEqual({ kind: "bytes" });
    expect(classifyImmutableReleaseArtifact("overseer_1.2.3-1_amd64.deb.asc")).toEqual({
      kind: "detached-signature",
      target: "overseer_1.2.3-1_amd64.deb",
    });
  });

  test("runs the disposable ephemeral-key test", async () => {
    await expect(runDisposableImmutableReleaseTest()).resolves.toBeUndefined();
  });

  test("requires an exact top-level source/readback set", async () => {
    await expect(
      verifyImmutableReleaseReadback({
        sourceDir: "/does/not/exist",
        readbackDir: "/does/not/exist",
        publicKeyPath: "/does/not/exist/key.asc",
      }),
    ).rejects.toThrow();
  });
});
