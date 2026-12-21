import { describe, expect, test } from "bun:test";
import type { CameraFrame, LumaPlane } from "./contract.ts";
import { FrameBuffer } from "./frame-buffer.ts";
import {
  computeVisualSignature,
  detailIntentFromPlan,
  detectHighDetailCropRect,
  recallFramesFromBuffer,
  resolveTemporalAnchor,
  scoreFrameSharpness,
  selectDistinctSharpFrames,
  toPixelCropRect,
  type TranscriptAnchor,
} from "./visual-recall.ts";
import type { RecallPlan } from "./recall-plan.ts";

const conversation = (
  relation: "before" | "during" | "after",
  ...anchors: number[]
): RecallPlan["moment"] => ({ kind: "conversation", relation, anchors });

function makeBlurryLuma(base = 100, width = 16, height = 16): LumaPlane {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = Math.min(255, Math.max(0, base + Math.round((x + y) / 4)));
    }
  }
  return { width, height, data };
}

function makeSharpPatternLuma(
  region: "top-left" | "center" | "bottom-right" | "right-band",
  width = 18,
  height = 18,
): LumaPlane {
  const data = new Uint8Array(width * height).fill(90);
  let x0 = 0;
  let x1 = width;
  let y0 = 0;
  let y1 = height;
  if (region === "top-left") {
    x0 = 1;
    x1 = 7;
    y0 = 1;
    y1 = 7;
  } else if (region === "center") {
    x0 = 6;
    x1 = 12;
    y0 = 6;
    y1 = 12;
  } else if (region === "bottom-right") {
    x0 = 11;
    x1 = 17;
    y0 = 11;
    y1 = 17;
  } else if (region === "right-band") {
    x0 = 10;
    x1 = 16;
    y0 = 2;
    y1 = 16;
  }

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      data[y * width + x] = (x + y) % 2 === 0 ? 245 : 15;
    }
  }
  return { width, height, data };
}

function makeSyntheticJpeg(seed: number, length: number, flat = false): Uint8Array {
  // Minimal SOI + SOS + scan payload + EOI structure so extractJpegScanBytes exercises real markers.
  const header = [0xff, 0xd8, 0xff, 0xda, 0x00, 0x06, 0x01, 0x01, 0x00, 0x00];
  const trailer = [0xff, 0xd9];
  const payloadLen = Math.max(8, length - header.length - trailer.length);
  const out = new Uint8Array(header.length + payloadLen + trailer.length);
  out.set(header, 0);
  for (let i = 0; i < payloadLen; i += 1) {
    out[header.length + i] = flat ? seed & 0xff : ((i * 73 + seed * 31) ^ (i >>> 1)) & 0xff;
  }
  out.set(trailer, header.length + payloadLen);
  return out;
}

function makeFrame(
  id: string,
  atMs: number,
  options: { width?: number; height?: number; bytes?: Uint8Array } = {},
): CameraFrame {
  return {
    id,
    atMs,
    mime: "image/jpeg",
    bytes: options.bytes ?? makeSyntheticJpeg(atMs, 64),
    width: options.width ?? 1280,
    height: options.height ?? 720,
  };
}

describe("resolveTemporalAnchor", () => {
  const anchors: TranscriptAnchor[] = [
    { atMs: 60_000, speaker: "user", text: "Let's check the red notebook on my desk." },
    {
      atMs: 180_000,
      speaker: "user",
      text: "Now let's troubleshoot the router firmware and VLAN.",
    },
    { atMs: 200_000, speaker: "assistant", text: "Okay, looking at the router configuration." },
    { atMs: 320_000, speaker: "user", text: "We should book the Lisbon hotel near Chiado." },
    {
      atMs: 420_000,
      speaker: "user",
      text: "After that we talked about cloudflared tunnel ingress.",
    },
  ];
  const retained = { oldestRetainedAtMs: 0 };

  test("turns planned seconds, just now, earlier and unspecified moments into windows", () => {
    const nowMs = 600_000;

    const twoMin = resolveTemporalAnchor(
      { kind: "seconds_ago", seconds: 120 },
      anchors,
      nowMs,
      retained,
    );
    expect(twoMin.matched).toBe(true);
    expect(twoMin.kind).toBe("relative_time");
    expect(twoMin.anchorAtMs).toBe(480_000);
    expect(twoMin.windowStartMs).toBe(450_000);
    expect(twoMin.windowEndMs).toBe(510_000);
    expect(twoMin.historyStatus).toBe("available");

    const thirtySec = resolveTemporalAnchor(
      { kind: "seconds_ago", seconds: 30 },
      anchors,
      nowMs,
      retained,
    );
    expect(thirtySec.kind).toBe("relative_time");
    expect(thirtySec.anchorAtMs).toBe(570_000);
    expect(thirtySec.windowStartMs).toBe(560_000);
    expect(thirtySec.windowEndMs).toBe(580_000);

    const fractional = resolveTemporalAnchor(
      { kind: "seconds_ago", seconds: 1.5 },
      anchors,
      nowMs,
      retained,
    );
    expect(fractional.anchorAtMs).toBe(598_500);
    expect(fractional.windowEndMs).toBe(600_000);

    const justNow = resolveTemporalAnchor({ kind: "just_now" }, anchors, nowMs, retained);
    expect(justNow.kind).toBe("just_now");
    expect(justNow.windowStartMs).toBe(585_000);
    expect(justNow.windowEndMs).toBe(600_000);

    const earlier = resolveTemporalAnchor({ kind: "earlier" }, anchors, nowMs, retained);
    expect(earlier.kind).toBe("earlier_general");
    expect(earlier.windowStartMs).toBe(0);
    expect(earlier.historyStatus).toBe("available");

    const unspecified = resolveTemporalAnchor({ kind: "unspecified" }, anchors, nowMs, retained);
    expect(unspecified.matched).toBe(false);
    expect(unspecified.kind).toBe("none");
    expect(unspecified.windowEndMs).toBe(nowMs);
  });

  test("resolves conversation moments (before / during / after) over every planned turn", () => {
    const nowMs = 600_000;

    // The router discussion spans turns 1 and 2: "before" starts at its first turn.
    const beforeRouter = resolveTemporalAnchor(
      conversation("before", 2, 1),
      anchors,
      nowMs,
      retained,
    );
    expect(beforeRouter.matched).toBe(true);
    expect(beforeRouter.kind).toBe("transcript_before");
    expect(beforeRouter.anchorAtMs).toBe(180_000);
    expect(beforeRouter.windowStartMs).toBe(120_000);
    expect(beforeRouter.windowEndMs).toBe(180_000);
    expect(beforeRouter.matchedTranscriptAnchor?.atMs).toBe(180_000);

    // "after" ends at its last turn.
    const afterRouter = resolveTemporalAnchor(
      conversation("after", 1, 2),
      anchors,
      nowMs,
      retained,
    );
    expect(afterRouter.kind).toBe("transcript_after");
    expect(afterRouter.anchorAtMs).toBe(200_000);
    expect(afterRouter.windowStartMs).toBe(200_000);
    expect(afterRouter.windowEndMs).toBe(260_000);
    expect(afterRouter.matchedTranscriptAnchor?.atMs).toBe(200_000);

    const duringRouter = resolveTemporalAnchor(
      conversation("during", 1, 2),
      anchors,
      nowMs,
      retained,
    );
    expect(duringRouter.kind).toBe("transcript_during");
    expect(duringRouter.anchorAtMs).toBe(190_000);
    expect(duringRouter.windowStartMs).toBe(165_000);
    expect(duringRouter.windowEndMs).toBe(215_000);

    const duringLisbon = resolveTemporalAnchor(conversation("during", 3), anchors, nowMs, retained);
    expect(duringLisbon.anchorAtMs).toBe(320_000);
    expect(duringLisbon.windowStartMs).toBe(305_000);
    expect(duringLisbon.windowEndMs).toBe(335_000);

    // "after" never reaches past the question.
    const afterCloudflared = resolveTemporalAnchor(
      conversation("after", 4),
      anchors,
      450_000,
      retained,
    );
    expect(afterCloudflared.windowStartMs).toBe(420_000);
    expect(afterCloudflared.windowEndMs).toBe(450_000);
  });

  test("leaves the window unnarrowed, with a diagnostic, when the plan names no supplied turn", () => {
    const missing = resolveTemporalAnchor(conversation("before", 9), anchors, 600_000, retained);
    expect(missing.matched).toBe(false);
    expect(missing.kind).toBe("none");
    expect(missing.windowStartMs).toBe(0);
    expect(missing.windowEndMs).toBe(600_000);
    expect(missing.diagnostic).toContain("names no turn");

    const noTranscript = resolveTemporalAnchor(
      conversation("during", 0),
      undefined,
      600_000,
      retained,
    );
    expect(noTranscript.matched).toBe(false);

    // A partly valid plan keeps the turns that exist.
    const partly = resolveTemporalAnchor(conversation("before", 9, 3), anchors, 600_000, retained);
    expect(partly.kind).toBe("transcript_before");
    expect(partly.anchorAtMs).toBe(320_000);
  });

  test("explicitly reports historyStatus=expired with oldestRetainedAtMs when window predates retention", () => {
    // 15 minutes into a call with a 10-minute buffer: oldest retained frame is at 300_000 ms (5:00).
    const nowMs = 900_000;
    const oldestRetainedAtMs = 300_000;

    const expiredRelative = resolveTemporalAnchor(
      { kind: "seconds_ago", seconds: 720 },
      anchors,
      nowMs,
      { oldestRetainedAtMs, retentionMs: 600_000 },
    );
    expect(expiredRelative.historyStatus).toBe("expired");
    expect(expiredRelative.oldestRetainedAtMs).toBe(300_000);
    expect(expiredRelative.diagnostic).toContain("10-minute in-memory frame buffer");
    expect(expiredRelative.diagnostic).toContain("12:00 ago");

    const expiredTranscript = resolveTemporalAnchor(conversation("before", 1, 2), anchors, nowMs, {
      oldestRetainedAtMs,
      retentionMs: 600_000,
    });
    // Router discussion started at 180_000 -> before window [120_000, 180_000] < oldestRetainedAtMs (300_000).
    expect(expiredTranscript.historyStatus).toBe("expired");
    expect(expiredTranscript.oldestRetainedAtMs).toBe(300_000);
    expect(expiredTranscript.diagnostic).toContain("predates the 10-minute in-memory frame buffer");
  });

  test("reports historyStatus=partial whenever windowStartMs < oldestRetainedAtMs <= windowEndMs (including transcript_before)", () => {
    // With oldestRetainedAtMs = 150_000, anchorAtMs (180_000) >= oldestRetainedAtMs, yet half the window expired!
    const partialBefore = resolveTemporalAnchor(conversation("before", 1), anchors, 600_000, {
      oldestRetainedAtMs: 150_000,
      retentionMs: 600_000,
    });
    expect(partialBefore.kind).toBe("transcript_before");
    expect(partialBefore.anchorAtMs).toBe(180_000);
    expect(partialBefore.windowStartMs).toBe(120_000);
    expect(partialBefore.windowEndMs).toBe(180_000);
    expect(partialBefore.historyStatus).toBe("partial");
    expect(partialBefore.diagnostic).toContain("starts before");
  });
});

describe("scoreFrameSharpness & selectDistinctSharpFrames", () => {
  test("ranks sharp frames strictly above blurry frames using luma or JPEG byte fallback", () => {
    const blurryLuma = makeBlurryLuma();
    const sharpLuma = makeSharpPatternLuma("center");
    expect(scoreFrameSharpness({ frame: makeFrame("s", 100), luma: sharpLuma })).toBeGreaterThan(
      scoreFrameSharpness({ frame: makeFrame("b", 100), luma: blurryLuma }) * 10,
    );

    const flatJpeg = makeFrame("flat", 100, { bytes: makeSyntheticJpeg(7, 80, true) });
    const detailedJpeg = makeFrame("detail", 100, { bytes: makeSyntheticJpeg(7, 640, false) });
    expect(scoreFrameSharpness(detailedJpeg)).toBeGreaterThan(scoreFrameSharpness(flatJpeg) * 5);
  });

  test("prefers sharpest visually distinct frames and suppresses clusters of near-identical blurry frames", () => {
    const blurryA = makeBlurryLuma(100, 18, 18);
    const sharpA = makeSharpPatternLuma("top-left", 18, 18);
    const sharpB = makeSharpPatternLuma("bottom-right", 18, 18);

    const candidates = [
      // 5 near-identical blurry duplicates around t=1000..1800
      { frame: makeFrame("blur-1", 1_000), luma: blurryA },
      { frame: makeFrame("blur-2", 1_200), luma: blurryA },
      { frame: makeFrame("blur-3", 1_400), luma: blurryA },
      { frame: makeFrame("blur-4", 1_600), luma: blurryA },
      { frame: makeFrame("blur-5", 1_800), luma: blurryA },
      // 1 crisp top-left view at t=2000 + duplicate slightly less sharp
      { frame: makeFrame("sharp-a", 2_000), luma: sharpA },
      { frame: makeFrame("sharp-a-dup", 2_200), luma: sharpA },
      // 1 crisp bottom-right view at t=3000
      { frame: makeFrame("sharp-b", 3_000), luma: sharpB },
    ];

    const picked = selectDistinctSharpFrames(candidates, { maxFrames: 4 });
    const ids = picked.map((entry) => entry.frame.id);
    expect(ids).toContain("sharp-a");
    expect(ids).toContain("sharp-b");
    expect(ids).not.toContain("sharp-a-dup");
    // At most one representative from the blurry cluster (never 5 blurry duplicates!)
    expect(ids.filter((id) => id.startsWith("blur-")).length).toBeLessThanOrEqual(1);
    // Returned in strict chronological order
    for (let i = 1; i < picked.length; i += 1) {
      expect(picked[i]!.frame.atMs).toBeGreaterThan(picked[i - 1]!.frame.atMs);
    }
  });
});

describe("OCR detail intent, high-detail crop rects, and recallFramesFromBuffer", () => {
  test("turns the plan's fine-detail judgment and region into full-resolution crops", () => {
    const bottomRight = detailIntentFromPlan({ fineDetail: true, region: "bottom-right" });
    expect(bottomRight.isOcrOrFineDetail).toBe(true);
    expect(bottomRight.preferFullResolution).toBe(true);
    expect(bottomRight.region).toBe("bottom-right");
    expect(bottomRight.suggestedCrops.map((crop) => crop.label)).toEqual([
      "bottom-right",
      "center",
    ]);
    expect(bottomRight.suggestedCrops[0]).toMatchObject({
      x: 0.4,
      y: 0.4,
      width: 0.6,
      height: 0.6,
    });

    const anywhere = detailIntentFromPlan({ fineDetail: true });
    expect(anywhere.suggestedCrops.map((crop) => crop.label)).toEqual(["center"]);

    const center = detailIntentFromPlan({ fineDetail: true, region: "center" });
    expect(center.suggestedCrops.map((crop) => crop.label)).toEqual(["center"]);

    // A region without fine detail asks for no crops.
    const casual = detailIntentFromPlan({ fineDetail: false, region: "top-left" });
    expect(casual.isOcrOrFineDetail).toBe(false);
    expect(casual.suggestedCrops).toEqual([]);
  });

  test("detectHighDetailCropRect locates the sharpest textured region and toPixelCropRect clamps cleanly", () => {
    const bottomRightDetail = makeSharpPatternLuma("bottom-right", 18, 18);
    const crop = detectHighDetailCropRect(bottomRightDetail);
    expect(crop.label).toBe("high-detail");
    expect(crop.x).toBeGreaterThanOrEqual(0.35);
    expect(crop.y).toBeGreaterThanOrEqual(0.35);

    const pixels = toPixelCropRect({ width: 1280, height: 720 }, crop);
    expect(pixels.x + pixels.width).toBeLessThanOrEqual(1280);
    expect(pixels.y + pixels.height).toBeLessThanOrEqual(720);
    expect(pixels.width).toBeGreaterThan(0);
    expect(pixels.height).toBeGreaterThan(0);
  });

  test("recallFramesFromBuffer selects exact transcript-anchored sharp frames, generates OCR crops, and refuses expired windows", async () => {
    const buffer = new FrameBuffer({ denseMs: 10_000, keyMs: 600_000 });
    const anchors: TranscriptAnchor[] = [
      { atMs: 180_000, text: "Let's check the router serial number now." },
      { atMs: 360_000, text: "Moving on to the Lisbon hotel booking." },
    ];

    const addKey = (id: string, atMs: number, luma: LumaPlane) => {
      buffer.add(makeFrame(id, atMs), {
        sharpness: scoreFrameSharpness({ frame: makeFrame(id, atMs), luma }),
        visualSignature: computeVisualSignature(luma),
      });
      buffer.keep(id);
    };

    // Frames before router discussion (120_000 .. 180_000): 3 blurry duplicates + 2 sharp frames
    const blurry = makeBlurryLuma(80, 18, 18);
    const sharpLabel = makeSharpPatternLuma("top-left", 18, 18);
    const sharpOther = makeSharpPatternLuma("right-band", 18, 18);
    addKey("pre-blur-1", 120_000, blurry);
    addKey("pre-blur-2", 135_000, blurry);
    addKey("pre-blur-3", 140_000, blurry);
    addKey("pre-sharp-label", 150_000, sharpLabel);
    addKey("pre-sharp-other", 170_000, sharpOther);
    // Unrelated later frames (during/after Lisbon)
    addKey("later-1", 360_000, makeSharpPatternLuma("center", 18, 18));
    addKey("later-2", 450_000, makeSharpPatternLuma("bottom-right", 18, 18));

    const cropCalls: Array<{ frameId: string; label: string }> = [];
    const recall = await recallFramesFromBuffer(buffer, {
      plan: { moment: conversation("before", 0), fineDetail: true },
      nowMs: 460_000,
      transcriptAnchors: anchors,
      focusLuma: sharpLabel,
      cropFrame: (frame, region) => {
        cropCalls.push({ frameId: frame.id, label: region.label });
        return makeSyntheticJpeg(99, 120);
      },
    });

    expect(recall.historyStatus).toBe("available");
    expect(recall.highResMode).toBe(true);
    expect(recall.temporalAnchor.kind).toBe("transcript_before");
    // Must only inspect pre-router frames (<= 180_000), never unrelated later Lisbon frames!
    expect(recall.frames.every((f) => f.atMs <= 180_000)).toBe(true);
    expect(recall.frames.some((f) => f.id === "pre-sharp-label")).toBe(true);
    expect(recall.frames.some((f) => f.id.includes("-crop-"))).toBe(true);
    expect(cropCalls.length).toBeGreaterThanOrEqual(1);

    // Advance buffer past 10 minutes so earlier frames expire, then request an expired window
    addKey("fresh-latest", 900_000, makeSharpPatternLuma("center", 18, 18));
    const expired = await recallFramesFromBuffer(buffer, {
      plan: { moment: conversation("before", 0), fineDetail: false },
      nowMs: 900_000,
      transcriptAnchors: anchors,
    });
    expect(expired.historyStatus).toBe("expired");
    expect(expired.frames).toEqual([]);
    expect(expired.oldestRetainedAtMs).toBeGreaterThan(180_000);
    expect(expired.diagnostic).toContain("10-minute in-memory frame buffer");
  });

  test("recallFramesFromBuffer uses per-frame highDetailCropRect over latest focusLuma and isolates cropFrame errors", async () => {
    const buffer = new FrameBuffer({ denseMs: 10_000, keyMs: 600_000 });
    const anchors: TranscriptAnchor[] = [
      { atMs: 180_000, text: "Let's check the router serial number now." },
    ];

    const historicalTopLeft = makeSharpPatternLuma("top-left", 18, 18);
    const latestBottomRight = makeSharpPatternLuma("bottom-right", 18, 18);

    const f1 = makeFrame("hist-tl", 150_000);
    buffer.add(f1, {
      sharpness: scoreFrameSharpness({ frame: f1, luma: historicalTopLeft }),
      visualSignature: computeVisualSignature(historicalTopLeft),
      highDetailCropRect: detectHighDetailCropRect(historicalTopLeft),
    });
    buffer.keep("hist-tl");

    const f2 = makeFrame("latest-br", 400_000);
    buffer.add(f2, {
      sharpness: scoreFrameSharpness({ frame: f2, luma: latestBottomRight }),
      visualSignature: computeVisualSignature(latestBottomRight),
      highDetailCropRect: detectHighDetailCropRect(latestBottomRight),
    });
    buffer.keep("latest-br");

    const croppedRegions: Array<{ frameId: string; x: number; y: number; label: string }> = [];
    const recall = await recallFramesFromBuffer(buffer, {
      plan: { moment: conversation("before", 0), fineDetail: true },
      nowMs: 420_000,
      transcriptAnchors: anchors,
      focusLuma: latestBottomRight,
      cropFrame: (frame, region) => {
        croppedRegions.push({ frameId: frame.id, x: region.x, y: region.y, label: region.label });
        return makeSyntheticJpeg(42, 120);
      },
    });

    expect(recall.materializedCropCount).toBeGreaterThanOrEqual(1);
    expect(croppedRegions[0]).toMatchObject({ frameId: "hist-tl", label: "high-detail" });
    // Top-left high-detail rect from hist-tl (x <= 0.1, y <= 0.1), NOT bottom-right from latestBottomRight!
    expect(croppedRegions[0]!.x).toBeLessThanOrEqual(0.1);
    expect(croppedRegions[0]!.y).toBeLessThanOrEqual(0.1);

    // Throwing cropFrame is isolated cleanly and falls back to full sharp frames with materializedCropCount=0.
    const fallbackRecall = await recallFramesFromBuffer(buffer, {
      plan: { moment: conversation("before", 0), fineDetail: true },
      nowMs: 420_000,
      transcriptAnchors: anchors,
      cropFrame: () => {
        throw new Error("synthetic crop failure");
      },
    });
    expect(fallbackRecall.materializedCropCount).toBe(0);
    expect(fallbackRecall.frames.map((f) => f.id)).toContain("hist-tl");
    expect(fallbackRecall.frames.some((f) => f.id.includes("-crop-"))).toBe(false);
  });
});

describe("non-finite and truncated-buffer defensive guards in visual-recall", () => {
  test("guards detectHighDetailCropRect, toPixelCropRect, computeVisualSignature, scoreFrameSharpness, selectDistinctSharpFrames, and resolveTemporalAnchor", () => {
    // Infinity / NaN / 0 / truncated luma must return safe fallback immediately (no infinite loop!)
    for (const badLuma of [
      { width: Number.POSITIVE_INFINITY, height: 18, data: new Uint8Array(64) },
      { width: 18, height: Number.POSITIVE_INFINITY, data: new Uint8Array(64) },
      { width: Number.NaN, height: 18, data: new Uint8Array(64) },
      { width: 0, height: 18, data: new Uint8Array(0) },
      { width: -10, height: 18, data: new Uint8Array(64) },
      { width: 18, height: 18, data: new Uint8Array(10) }, // truncated
    ]) {
      const rect = detectHighDetailCropRect(badLuma);
      expect(rect).toEqual({ x: 0.15, y: 0.15, width: 0.7, height: 0.7, label: "center" });

      const sig = computeVisualSignature(badLuma, Number.NaN);
      expect(sig).toHaveLength(64);
      expect(sig.every((v) => v === 128)).toBe(true);
    }

    expect(
      computeVisualSignature(makeSharpPatternLuma("center"), Number.POSITIVE_INFINITY),
    ).toHaveLength(64);
    expect(computeVisualSignature(makeSharpPatternLuma("center"), 0)).toHaveLength(64);

    // toPixelCropRect with non-finite dims and coords
    const clampedPx = toPixelCropRect(
      { width: Number.NaN, height: Number.POSITIVE_INFINITY },
      {
        x: Number.NEGATIVE_INFINITY,
        y: Number.NaN,
        width: Number.POSITIVE_INFINITY,
        height: 0,
        label: "bad",
      },
    );
    expect(Number.isFinite(clampedPx.x)).toBe(true);
    expect(Number.isFinite(clampedPx.y)).toBe(true);
    expect(clampedPx.width).toBeGreaterThanOrEqual(1);
    expect(clampedPx.height).toBeGreaterThanOrEqual(1);

    // scoreFrameSharpness with non-finite dimensions / sharpness / truncated luma
    expect(scoreFrameSharpness(makeFrame("nan-w", 100, { width: Number.NaN, height: 720 }))).toBe(
      0,
    );
    expect(
      scoreFrameSharpness(
        makeFrame("inf-h", 100, { width: 1280, height: Number.POSITIVE_INFINITY }),
      ),
    ).toBe(0);
    expect(scoreFrameSharpness(makeFrame("zero-w", 100, { width: 0, height: 720 }))).toBe(0);
    expect(
      Number.isFinite(
        scoreFrameSharpness({
          frame: makeFrame("trunc", 100),
          luma: { width: 18, height: 18, data: new Uint8Array(5) },
          sharpness: Number.POSITIVE_INFINITY,
        }),
      ),
    ).toBe(true);

    // selectDistinctSharpFrames must NOT let one malformed frame poison valid frames to []
    const validSharpA = {
      frame: makeFrame("valid-a", 1_000),
      luma: makeSharpPatternLuma("top-left", 18, 18),
    };
    const validSharpB = {
      frame: makeFrame("valid-b", 2_000),
      luma: makeSharpPatternLuma("bottom-right", 18, 18),
    };
    const picked = selectDistinctSharpFrames(
      [
        { frame: makeFrame("bad-nan-time", Number.NaN), sharpness: Number.NaN },
        {
          frame: makeFrame("bad-inf-time", Number.POSITIVE_INFINITY),
          sharpness: Number.POSITIVE_INFINITY,
        },
        { frame: makeFrame("bad-neg-time", -500), sharpness: 500 },
        {
          frame: makeFrame("bad-dims", 1_500, { width: Number.NaN, height: 0 }),
          sharpness: Number.POSITIVE_INFINITY,
        },
        validSharpA,
        validSharpB,
      ],
      { maxFrames: 4 },
    );
    const pickedIds = picked.map((entry) => entry.frame.id);
    expect(pickedIds).toContain("valid-a");
    expect(pickedIds).toContain("valid-b");
    expect(pickedIds).not.toContain("bad-nan-time");
    expect(pickedIds).not.toContain("bad-inf-time");
    expect(pickedIds).not.toContain("bad-neg-time");

    // resolveTemporalAnchor with non-finite nowMs, seconds and anchors
    const badAnchorResult = resolveTemporalAnchor(
      { kind: "seconds_ago", seconds: 120 },
      [{ atMs: Number.NaN, text: "router firmware" }],
      Number.NaN,
      { oldestRetainedAtMs: Number.POSITIVE_INFINITY, retentionMs: -100 },
    );
    expect(badAnchorResult.matched).toBe(false);
    expect(Number.isFinite(badAnchorResult.windowStartMs)).toBe(true);
    expect(Number.isFinite(badAnchorResult.windowEndMs)).toBe(true);

    const badSeconds = resolveTemporalAnchor(
      { kind: "seconds_ago", seconds: Number.NaN },
      undefined,
      600_000,
    );
    expect(badSeconds.matched).toBe(false);

    const badTurn = resolveTemporalAnchor(
      conversation("before", 0),
      [{ atMs: Number.NaN, text: "router firmware" }],
      600_000,
    );
    expect(badTurn.matched).toBe(false);
  });

  test("directional recall expansion never crosses before, after, or just_now temporal anchors", async () => {
    const buffer = new FrameBuffer({ denseMs: 600_000, keyMs: 600_000 });
    // Frames exist ONLY at t=10_000 (far before anchor) and t=250_000 (after anchor), with a gap
    // around the anchor at t=200_000.
    buffer.add(makeFrame("early", 10_000));
    buffer.add(makeFrame("after-event", 250_000));

    const anchor = [{ atMs: 200_000, text: "Let's review the router config." }];

    // 1) "before the router config" with zero frames in [155s, 200s] MUST NOT cross past 200s
    //    and return `after-event` (250s).
    const beforeRecall = await recallFramesFromBuffer(buffer, {
      plan: { moment: conversation("before", 0), fineDetail: false },
      nowMs: 300_000,
      transcriptAnchors: anchor,
    });
    expect(beforeRecall.temporalAnchor.kind).toBe("transcript_before");
    expect(beforeRecall.frames.every((f) => f.atMs <= 200_000)).toBe(true);
    expect(beforeRecall.frames.map((f) => f.id)).not.toContain("after-event");

    // 2) "after the router config" when only frames BEFORE 200s exist MUST NOT cross before 200s.
    const beforeOnlyBuffer = new FrameBuffer({ denseMs: 600_000, keyMs: 600_000 });
    beforeOnlyBuffer.add(makeFrame("before-event", 180_000));
    const afterRecall = await recallFramesFromBuffer(beforeOnlyBuffer, {
      plan: { moment: conversation("after", 0), fineDetail: false },
      nowMs: 300_000,
      transcriptAnchors: anchor,
    });
    expect(afterRecall.temporalAnchor.kind).toBe("transcript_after");
    expect(afterRecall.frames).toEqual([]);
    expect(afterRecall.historyStatus).toBe("empty");

    // 3) "just now" at t=300_000 when newest frame is at t=250_000 (50s old) MUST NOT expand 60s
    //    backward and serve stale 50s-old frames as "just now".
    const justNowRecall = await recallFramesFromBuffer(buffer, {
      plan: { moment: { kind: "just_now" }, fineDetail: false },
      nowMs: 300_000,
    });
    expect(justNowRecall.temporalAnchor.kind).toBe("just_now");
    expect(justNowRecall.frames).toEqual([]);
    expect(justNowRecall.historyStatus).toBe("empty");
  });
});
