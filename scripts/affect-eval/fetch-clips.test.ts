import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildSpliceFfmpegCommand,
  buildSpliceFilterComplex,
  decideChecksumOutcome,
  parseAffectManifest,
  parseCliArgs,
  parseFfmpegVersion,
  parseSequenceLabelFile,
  resolveEvalDataDir,
} from "./fetch-clips.ts";

const VALID_SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);

const minimalManifest = {
  version: 1,
  sources: [
    {
      sourceId: "tune-zip",
      kind: "zip-archive",
      dataset: "ravdess",
      actorId: "actor-01",
      split: "tuning",
      url: "https://zenodo.org/api/records/1188976/files/Video_Speech_Actor_01.zip/content",
      filename: "ravdess/Video_Speech_Actor_01.zip",
      byteLength: 1000,
      sha256: VALID_SHA,
      license: "CC-BY-NC-SA-4.0",
      licenseUrl: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
      attribution: "Livingstone and Russo",
    },
    {
      sourceId: "tune-direct",
      kind: "direct-video",
      dataset: "wikimedia-commons",
      actorId: "actor-02",
      split: "tuning",
      url: "https://upload.wikimedia.org/wikipedia/commons/example.webm",
      filename: "wikimedia/example.webm",
      byteLength: 500,
      sha256: OTHER_SHA,
      license: "CC-BY-SA-3.0",
      licenseUrl: "https://creativecommons.org/licenses/by-sa/3.0/",
      attribution: "Example Author",
    },
  ],
  sequences: [
    {
      sequenceId: "tune-sample-01",
      split: "tuning",
      ownerActorId: "actor-01",
      expectedDurationS: 130,
      width: 1280,
      height: 720,
      fps: 30,
      audioSampleRate: 48000,
      sha256: VALID_SHA,
      ffmpegVersion: "9.1",
      ffmpegEncodeArgs: ["-c:v", "libx264", "-c:a", "aac"],
      segments: [
        {
          segmentId: "seg-01",
          sourceId: "tune-zip",
          archiveMember: "Actor_01/clip.mp4",
          trimStartS: 0.1,
          durationS: 70,
          hasAudio: true,
          role: "baseline",
        },
        {
          segmentId: "seg-02",
          sourceId: "tune-direct",
          trimStartS: 0,
          durationS: 60,
          hasAudio: false,
          role: "hard_negative",
        },
      ],
      dialogueTurns: [],
      description: "Minimal test sequence",
    },
  ],
};

describe("checked-in affect-eval manifest and ground-truth labels", () => {
  test("parses clips.json with strict tuning/held-out isolation", () => {
    const raw: unknown = JSON.parse(readFileSync(join(import.meta.dir, "clips.json"), "utf8"));
    const manifest = parseAffectManifest(raw);

    const tuningSeqs = manifest.sequences.filter((s) => s.split === "tuning");
    const heldOutSeqs = manifest.sequences.filter((s) => s.split === "held-out");
    expect(tuningSeqs.length).toBeGreaterThanOrEqual(4);
    expect(heldOutSeqs.length).toBeGreaterThanOrEqual(2);

    const tuningActors = new Set(
      manifest.sources.filter((s) => s.split === "tuning").map((s) => s.actorId),
    );
    const heldOutActors = new Set(
      manifest.sources.filter((s) => s.split === "held-out").map((s) => s.actorId),
    );
    for (const actor of tuningActors) {
      expect(heldOutActors.has(actor)).toBe(false);
    }
  });

  test("every sequence has a matching two-pass label file covering 100% of segments and timeline", () => {
    const manifest = parseAffectManifest(
      JSON.parse(readFileSync(join(import.meta.dir, "clips.json"), "utf8")),
    );

    const labelFilesBySplit = {
      tuning: readdirSync(join(import.meta.dir, "labels/tuning"))
        .filter((f) => f.endsWith(".json"))
        .toSorted(),
      "held-out": readdirSync(join(import.meta.dir, "labels/held-out"))
        .filter((f) => f.endsWith(".json"))
        .toSorted(),
    };

    const totalLabelFiles = labelFilesBySplit.tuning.length + labelFilesBySplit["held-out"].length;
    expect(totalLabelFiles).toBe(manifest.sequences.length);

    for (const seq of manifest.sequences) {
      const labelPath = join(import.meta.dir, "labels", seq.split, `${seq.sequenceId}.json`);
      const label = parseSequenceLabelFile(JSON.parse(readFileSync(labelPath, "utf8")));

      expect(label.sequenceId).toBe(seq.sequenceId);
      expect(label.split).toBe(seq.split);
      expect(label.ownerActorId).toBe(seq.ownerActorId);
      expect(label.durationMs).toBe(Math.round(seq.expectedDurationS * 1000));
      expect(label.dialogueTurns).toEqual(seq.dialogueTurns);

      // Compute exact segment start/end times from clips.json and verify contiguous alignment
      const segRanges = new Map<string, { startMs: number; endMs: number }>();
      let cursorMs = 0;
      for (const seg of seq.segments) {
        const durMs = Math.round(seg.durationS * 1000);
        segRanges.set(seg.segmentId, { startMs: cursorMs, endMs: cursorMs + durMs });
        cursorMs += durMs;
      }
      expect(cursorMs).toBe(label.durationMs);

      const seenSegIds: string[] = [];
      let expectedWindowStartMs = 0;
      for (const win of label.windows) {
        expect(win.startMs).toBe(expectedWindowStartMs);
        const firstSeg = segRanges.get(win.segmentIds[0]!);
        const lastSeg = segRanges.get(win.segmentIds.at(-1)!);
        expect(firstSeg?.startMs).toBe(win.startMs);
        expect(lastSeg?.endMs).toBe(win.endMs);
        seenSegIds.push(...win.segmentIds);
        expectedWindowStartMs = win.endMs;
      }

      expect(expectedWindowStartMs).toBe(label.durationMs);
      expect(seenSegIds).toEqual(seq.segments.map((s) => s.segmentId));
      expect(label.verification.pass1Pass2AgreementRate).toBeGreaterThanOrEqual(0.75);
    }
  });
});

describe("manifest and label schema validation", () => {
  test("rejects split leakage, duplicate ids, bad archiveMember usage, and invalid digests", () => {
    expect(() => parseAffectManifest({ ...minimalManifest, version: 2 })).toThrow();

    const leaked = structuredClone(minimalManifest);
    leaked.sources[1]!.split = "held-out";
    expect(() => parseAffectManifest(leaked)).toThrow("Split leak");

    const sharedActor = structuredClone(minimalManifest);
    sharedActor.sources[1]!.split = "held-out";
    sharedActor.sources[1]!.actorId = "actor-01";
    expect(() => parseAffectManifest(sharedActor)).toThrow("appears in both");

    const missingMember = structuredClone(minimalManifest);
    delete missingMember.sequences[0]!.segments[0]!.archiveMember;
    expect(() => parseAffectManifest(missingMember)).toThrow("archiveMember is required");

    const extraMember = structuredClone(minimalManifest);
    (extraMember.sequences[0]!.segments[1] as Record<string, unknown>).archiveMember = "bad.mp4";
    expect(() => parseAffectManifest(extraMember)).toThrow("archiveMember must be omitted");

    const badSha = structuredClone(minimalManifest);
    badSha.sources[0]!.sha256 = "not-hex";
    expect(() => parseAffectManifest(badSha)).toThrow("sha256");
  });

  test("rejects label files with overlapping windows, action conflicts, or mismatched agreement counts", () => {
    const validLabel = JSON.parse(
      readFileSync(join(import.meta.dir, "labels/tuning/tune-hard-negatives-01.json"), "utf8"),
    );

    const overlapping = structuredClone(validLabel);
    overlapping.windows[1].startMs = 60000;
    expect(() => parseSequenceLabelFile(overlapping)).toThrow("overlaps previous window");

    const conflictAction = structuredClone(validLabel);
    conflictAction.windows[0].forbiddenSocialActions.push("remain_silent");
    expect(() => parseSequenceLabelFile(conflictAction)).toThrow("both allowed and forbidden");

    const badAgreement = structuredClone(validLabel);
    badAgreement.verification.pass1Pass2AgreementCount = 0;
    expect(() => parseSequenceLabelFile(badAgreement)).toThrow("pass1Pass2AgreementCount");
  });
});

describe("CLI, ffmpeg splice builder, and checksum decisions", () => {
  test("parses CLI arguments and resolves data dir from env", () => {
    const defaults = { manifestPath: "/default/clips.json", dataDir: "/default/data" };
    expect(parseCliArgs([], defaults)).toEqual({
      manifestPath: "/default/clips.json",
      dataDir: "/default/data",
      sequenceFilter: undefined,
    });
    expect(
      parseCliArgs(
        ["--manifest", "m.json", "--data-dir=/tmp/affect", "--sequence", "tune-hard-negatives-01"],
        defaults,
      ),
    ).toEqual({
      manifestPath: resolve("m.json"),
      dataDir: resolve("/tmp/affect"),
      sequenceFilter: "tune-hard-negatives-01",
    });
    expect(() => parseCliArgs(["--manifest"], defaults)).toThrow("Missing path");
    expect(() => parseCliArgs(["--sequence="], defaults)).toThrow("Missing id");
    expect(() => parseCliArgs(["--bogus"], defaults)).toThrow("Unknown argument");

    expect(resolveEvalDataDir({ OVERSEER_AFFECT_EVAL_DIR: "/tmp/custom-affect" })).toBe(
      resolve("/tmp/custom-affect"),
    );
  });

  test("builds deterministic filter_complex with real audio and synthesized silence", () => {
    const manifest = parseAffectManifest(minimalManifest);
    const seq = manifest.sequences[0]!;
    const { filterComplex, segmentCount } = buildSpliceFilterComplex(seq);

    expect(segmentCount).toBe(2);
    expect(filterComplex).toContain("[0:v]trim=start=0.1:duration=70");
    expect(filterComplex).toContain("[0:a]atrim=start=0.1:duration=70");
    expect(filterComplex).toContain("anullsrc=r=48000:cl=stereo,atrim=duration=60");
    expect(filterComplex).toContain("concat=n=2:v=1:a=1[vout][aout]");

    const cmd = buildSpliceFfmpegCommand(seq, ["/in/a.mp4", "/in/b.webm"], "/out/seq.mp4");
    expect(cmd.slice(0, 9)).toEqual([
      "ffmpeg",
      "-y",
      "-nostdin",
      "-loglevel",
      "error",
      "-i",
      "/in/a.mp4",
      "-i",
      "/in/b.webm",
    ]);
    expect(cmd.at(-1)).toBe("/out/seq.mp4");
    expect(() => buildSpliceFfmpegCommand(seq, ["/only-one.mp4"], "/out/seq.mp4")).toThrow(
      "Expected 2 input paths",
    );
  });

  test("parses ffmpeg version and decides checksum outcomes", () => {
    expect(parseFfmpegVersion("ffmpeg version 9.1 Copyright (c) 2000-2026")).toBe("9.1");
    expect(() => parseFfmpegVersion("bad banner")).toThrow("Could not parse ffmpeg version");

    expect(
      decideChecksumOutcome({
        itemId: "seq-1",
        expectedSha256: VALID_SHA,
        actualSha256: VALID_SHA,
        expectedFfmpegVersion: "9.1",
        currentFfmpegVersion: "9.1",
      }),
    ).toEqual({ status: "match" });

    const err = decideChecksumOutcome({
      itemId: "seq-1",
      expectedSha256: VALID_SHA,
      actualSha256: OTHER_SHA,
      expectedFfmpegVersion: "9.1",
      currentFfmpegVersion: "9.1",
    });
    expect(err.status).toBe("mismatch-error");

    const warn = decideChecksumOutcome({
      itemId: "seq-1",
      expectedSha256: VALID_SHA,
      actualSha256: OTHER_SHA,
      expectedFfmpegVersion: "9.1",
      currentFfmpegVersion: "8.0",
    });
    expect(warn.status).toBe("mismatch-warn");
  });
});
