import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildFfmpegCommand,
  decideChecksumOutcome,
  parseCliArgs,
  parseClipManifest,
  parseFfmpegVersion,
} from "./fetch-clips.ts";

const VALID_SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);

const validManifest = {
  version: 1,
  clips: [
    {
      clipId: "kitchen-sample",
      sourceVideoId: "P04_113",
      url: "https://data.bris.ac.uk/datasets/example/P04_113.MP4",
      startS: 240,
      durationS: 240,
      sourceByteLength: 3581879546,
      sha256: VALID_SHA,
      ffmpegVersion: "9.1",
      ffmpegArgs: ["-an", "-vf", "scale=1280:-2", "-c:v", "libx264"],
    },
  ],
};

describe("clip manifest parsing", () => {
  test("parses the checked-in clips.json manifest", () => {
    const raw: unknown = JSON.parse(readFileSync(join(import.meta.dir, "clips.json"), "utf8"));
    const manifest = parseClipManifest(raw);
    expect(manifest.clips.length).toBeGreaterThanOrEqual(1);
    expect(manifest.clips[0]?.clipId).toBe("p04-113-kitchen");
  });

  test("parses a valid manifest", () => {
    const manifest = parseClipManifest(validManifest);
    expect(manifest.version).toBe(1);
    expect(manifest.clips).toHaveLength(1);
    expect(manifest.clips[0]?.clipId).toBe("kitchen-sample");
  });

  test("rejects unsupported version, duplicate ids, bad digest, and invalid timings", () => {
    expect(() => parseClipManifest({ ...validManifest, version: 2 })).toThrow("Unsupported");
    expect(() =>
      parseClipManifest({
        version: 1,
        clips: [validManifest.clips[0], validManifest.clips[0]],
      }),
    ).toThrow("Duplicate clipId");

    const badDigest = structuredClone(validManifest);
    badDigest.clips[0]!.sha256 = "not-a-sha256";
    expect(() => parseClipManifest(badDigest)).toThrow("sha256");

    const badDuration = structuredClone(validManifest);
    badDuration.clips[0]!.durationS = 0;
    expect(() => parseClipManifest(badDuration)).toThrow("durationS");

    const badId = structuredClone(validManifest);
    badId.clips[0]!.clipId = "P04_113";
    expect(() => parseClipManifest(badId)).toThrow("clipId");
  });

  test("parses --manifest flag and rejects unknown flags", () => {
    expect(parseCliArgs([], "/default/clips.json")).toEqual({
      manifestPath: "/default/clips.json",
    });
    expect(parseCliArgs(["--manifest", "custom/clips.json"], "/default/clips.json")).toEqual({
      manifestPath: resolve("custom/clips.json"),
    });
    expect(parseCliArgs(["--manifest=/tmp/other.json"], "/default/clips.json")).toEqual({
      manifestPath: resolve("/tmp/other.json"),
    });
    expect(() => parseCliArgs(["--manifest"], "/default/clips.json")).toThrow("Missing path");
    expect(() => parseCliArgs(["--unknown"], "/default/clips.json")).toThrow("Unknown argument");
  });

  test("parses ffmpeg version banner and builds range command", () => {
    expect(parseFfmpegVersion("ffmpeg version 9.1 Copyright (c) 2000-2026\nbuilt with clang")).toBe(
      "9.1",
    );
    expect(() => parseFfmpegVersion("unexpected output")).toThrow("Could not parse ffmpeg version");

    const clip = parseClipManifest(validManifest).clips[0]!;
    expect(buildFfmpegCommand(clip, "/tmp/out.mp4")).toEqual([
      "ffmpeg",
      "-y",
      "-nostdin",
      "-loglevel",
      "error",
      "-ss",
      "240",
      "-i",
      clip.url,
      "-t",
      "240",
      "-an",
      "-vf",
      "scale=1280:-2",
      "-c:v",
      "libx264",
      "/tmp/out.mp4",
    ]);
  });
});

describe("checksum decision", () => {
  test("matches when digest is identical", () => {
    expect(
      decideChecksumOutcome({
        clipId: "kitchen-sample",
        expectedSha256: VALID_SHA,
        actualSha256: VALID_SHA,
        expectedFfmpegVersion: "9.1",
        currentFfmpegVersion: "9.1",
      }),
    ).toEqual({ status: "match" });
  });

  test("errors on digest mismatch under the same ffmpeg version", () => {
    const decision = decideChecksumOutcome({
      clipId: "kitchen-sample",
      expectedSha256: VALID_SHA,
      actualSha256: OTHER_SHA,
      expectedFfmpegVersion: "9.1",
      currentFfmpegVersion: "9.1",
    });
    expect(decision.status).toBe("mismatch-error");
    if (decision.status === "mismatch-error") {
      expect(decision.message).toContain("same ffmpeg version 9.1");
      expect(decision.message).toContain(VALID_SHA);
      expect(decision.message).toContain(OTHER_SHA);
    }
  });

  test("warns instead of failing on digest mismatch under a different ffmpeg version", () => {
    const decision = decideChecksumOutcome({
      clipId: "kitchen-sample",
      expectedSha256: VALID_SHA,
      actualSha256: OTHER_SHA,
      expectedFfmpegVersion: "9.1",
      currentFfmpegVersion: "7.1.1",
    });
    expect(decision.status).toBe("mismatch-warn");
    if (decision.status === "mismatch-warn") {
      expect(decision.message).toContain("9.1");
      expect(decision.message).toContain("7.1.1");
    }
  });
});
