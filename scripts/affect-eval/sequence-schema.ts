import {
  PERCEIVED_STATES,
  SOCIAL_ACTIONS,
  type ContradictionFlag,
  type MicroExpressionKind,
  type OwnerGateStatus,
} from "../../packages/camera-affect/src/contract.ts";
import { z } from "../../packages/camera-affect/node_modules/zod/index.js";

const SLUG_PATTERN = /^[a-z0-9-]+$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export const SPLIT_VALUES = ["tuning", "held-out"] as const;
export type EvalSplit = (typeof SPLIT_VALUES)[number];

export const OWNER_GATE_VALUES: readonly [OwnerGateStatus, ...OwnerGateStatus[]] = [
  "disabled",
  "unenrolled",
  "matched",
  "non_owner",
  "no_face",
  "occluded",
];

export const CONTRADICTION_VALUES: readonly [ContradictionFlag, ...ContradictionFlag[]] = [
  "smiling_while_venting",
  "verbal_fine_visual_slump",
  "flat_voice_heavy_droop",
  "laughing_while_tense",
];

export const MICRO_EXPRESSION_VALUES: readonly [MicroExpressionKind, ...MicroExpressionKind[]] = [
  "smile_flash",
  "brow_furrow_flash",
  "wince_flash",
  "eyebrow_raise_flash",
];

export const HARD_NEGATIVE_KINDS = [
  "talking",
  "yawn_lookalike",
  "slow_blink",
  "brow_squint",
  "eye_rub_lookalike",
  "gaze_away",
  "surprise_flash",
  "micro_expression",
  "non_owner_distress",
  "neutral_reading",
] as const;

export const SEGMENT_ROLES = [
  "baseline",
  "talking",
  "hard_negative",
  "amused",
  "tired",
  "frustrated",
  "sad",
  "distressed",
  "micro_expression",
  "non_owner",
  "recovery",
] as const;

export const PerceivedStateSchema = z.enum(PERCEIVED_STATES);
export const SocialActionSchema = z.enum(SOCIAL_ACTIONS);
export const OwnerGateStatusSchema = z.enum(OWNER_GATE_VALUES);
export const ContradictionFlagSchema = z.enum(CONTRADICTION_VALUES);
export const MicroExpressionKindSchema = z.enum(MICRO_EXPRESSION_VALUES);
export const EvalSplitSchema = z.enum(SPLIT_VALUES);
export const HardNegativeKindSchema = z.enum(HARD_NEGATIVE_KINDS);
export const SegmentRoleSchema = z.enum(SEGMENT_ROLES);

export const AffectEvalSourceSchema = z.object({
  sourceId: z.string().regex(SLUG_PATTERN, "sourceId must match /^[a-z0-9-]+$/"),
  kind: z.enum(["zip-archive", "direct-video"]),
  dataset: z.enum(["ravdess", "wikimedia-commons"]),
  actorId: z.string().regex(SLUG_PATTERN, "actorId must match /^[a-z0-9-]+$/"),
  split: EvalSplitSchema,
  url: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://") || value.startsWith("http://"), {
      message: "url must use http or https",
    }),
  filename: z.string().min(1),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(SHA256_PATTERN, "sha256 must be a 64-character lowercase hex digest"),
  license: z.string().min(1),
  licenseUrl: z.string().url(),
  attribution: z.string().min(1),
  citation: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
});

export const SpliceSegmentSchema = z.object({
  segmentId: z.string().regex(SLUG_PATTERN, "segmentId must match /^[a-z0-9-]+$/"),
  sourceId: z.string().regex(SLUG_PATTERN, "sourceId must match /^[a-z0-9-]+$/"),
  archiveMember: z.string().min(1).optional(),
  trimStartS: z.number().finite().min(0),
  durationS: z.number().finite().positive(),
  hasAudio: z.boolean(),
  role: SegmentRoleSchema,
  notes: z.string().min(1).optional(),
});

export const PairedDialogueTurnSchema = z.object({
  atMs: z.number().int().min(0),
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1),
  expectedContradiction: ContradictionFlagSchema.optional(),
});

export const SequenceSpecSchema = z.object({
  sequenceId: z.string().regex(SLUG_PATTERN, "sequenceId must match /^[a-z0-9-]+$/"),
  split: EvalSplitSchema,
  ownerActorId: z.string().regex(SLUG_PATTERN, "ownerActorId must match /^[a-z0-9-]+$/"),
  expectedDurationS: z.number().finite().min(120).max(245),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().finite().positive(),
  audioSampleRate: z.number().int().positive(),
  sha256: z.string().regex(SHA256_PATTERN, "sha256 must be a 64-character lowercase hex digest"),
  ffmpegVersion: z.string().min(1),
  ffmpegEncodeArgs: z.array(z.string().min(1)).min(1),
  segments: z.array(SpliceSegmentSchema).min(1),
  dialogueTurns: z.array(PairedDialogueTurnSchema),
  description: z.string().min(1),
});

export const AffectClipsManifestSchema = z
  .object({
    version: z.literal(1),
    sources: z.array(AffectEvalSourceSchema).min(1),
    sequences: z.array(SequenceSpecSchema).min(1),
  })
  .superRefine((manifest, ctx) => {
    const sourcesById = new Map<string, (typeof manifest.sources)[number]>();
    const filenames = new Set<string>();
    const actorSplits = new Map<string, EvalSplit>();

    for (const [index, source] of manifest.sources.entries()) {
      if (sourcesById.has(source.sourceId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sources", index, "sourceId"],
          message: `Duplicate sourceId: ${source.sourceId}`,
        });
      }
      sourcesById.set(source.sourceId, source);

      if (filenames.has(source.filename)) {
        ctx.addIssue({
          code: "custom",
          path: ["sources", index, "filename"],
          message: `Duplicate source filename: ${source.filename}`,
        });
      }
      filenames.add(source.filename);

      const previousSplit = actorSplits.get(source.actorId);
      if (previousSplit && previousSplit !== source.split) {
        ctx.addIssue({
          code: "custom",
          path: ["sources", index, "actorId"],
          message: `Actor ${source.actorId} appears in both ${previousSplit} and ${source.split} splits`,
        });
      }
      actorSplits.set(source.actorId, source.split);
    }

    const sequenceIds = new Set<string>();
    for (const [seqIndex, seq] of manifest.sequences.entries()) {
      if (sequenceIds.has(seq.sequenceId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sequences", seqIndex, "sequenceId"],
          message: `Duplicate sequenceId: ${seq.sequenceId}`,
        });
      }
      sequenceIds.add(seq.sequenceId);

      const ownerSplit = actorSplits.get(seq.ownerActorId);
      if (!ownerSplit) {
        ctx.addIssue({
          code: "custom",
          path: ["sequences", seqIndex, "ownerActorId"],
          message: `Unknown ownerActorId: ${seq.ownerActorId}`,
        });
      } else if (ownerSplit !== seq.split) {
        ctx.addIssue({
          code: "custom",
          path: ["sequences", seqIndex, "ownerActorId"],
          message: `Owner actor ${seq.ownerActorId} belongs to ${ownerSplit}, not ${seq.split}`,
        });
      }

      const segmentIds = new Set<string>();
      for (const [segIndex, seg] of seq.segments.entries()) {
        if (segmentIds.has(seg.segmentId)) {
          ctx.addIssue({
            code: "custom",
            path: ["sequences", seqIndex, "segments", segIndex, "segmentId"],
            message: `Duplicate segmentId ${seg.segmentId} in ${seq.sequenceId}`,
          });
        }
        segmentIds.add(seg.segmentId);

        const source = sourcesById.get(seg.sourceId);
        if (!source) {
          ctx.addIssue({
            code: "custom",
            path: ["sequences", seqIndex, "segments", segIndex, "sourceId"],
            message: `Unknown sourceId ${seg.sourceId} in ${seq.sequenceId}`,
          });
          continue;
        }

        if (source.split !== seq.split) {
          ctx.addIssue({
            code: "custom",
            path: ["sequences", seqIndex, "segments", segIndex, "sourceId"],
            message: `Split leak: ${seq.split} sequence ${seq.sequenceId} references ${source.split} source ${source.sourceId}`,
          });
        }

        if (source.kind === "zip-archive" && !seg.archiveMember) {
          ctx.addIssue({
            code: "custom",
            path: ["sequences", seqIndex, "segments", segIndex, "archiveMember"],
            message: `archiveMember is required for zip-archive source ${source.sourceId}`,
          });
        }
        if (source.kind === "direct-video" && seg.archiveMember) {
          ctx.addIssue({
            code: "custom",
            path: ["sequences", seqIndex, "segments", segIndex, "archiveMember"],
            message: `archiveMember must be omitted for direct-video source ${source.sourceId}`,
          });
        }
      }
    }
  });

export const Pass1VisualObservationSchema = z.object({
  facialState: z.string().min(1),
  intensity: z.enum(["none", "low", "moderate", "strong"]),
  faceQuality: z.enum(["clear", "partial", "occluded"]),
  artifacts: z.string().min(1),
  notes: z.string().min(1),
});

export const Pass2VisualReviewSchema = z.object({
  facialState: z.string().min(1),
  intensity: z.enum(["none", "low", "moderate", "strong"]),
  boundaryVerified: z.boolean(),
  agreedWithPass1: z.boolean(),
  resolutionNotes: z.string().min(1).optional(),
});

export const AffectLabelWindowSchema = z
  .object({
    windowId: z.string().regex(SLUG_PATTERN, "windowId must match /^[a-z0-9-]+$/"),
    startMs: z.number().int().min(0),
    endMs: z.number().int().positive(),
    segmentIds: z.array(z.string().min(1)).min(1),
    actorId: z.string().regex(SLUG_PATTERN, "actorId must match /^[a-z0-9-]+$/"),
    ownerGateExpected: OwnerGateStatusSchema,
    expectedState: PerceivedStateSchema,
    acceptableStates: z.array(PerceivedStateSchema).min(1),
    expectedSocialAction: SocialActionSchema,
    allowedSocialActions: z.array(SocialActionSchema).min(1),
    forbiddenSocialActions: z.array(SocialActionSchema),
    hardNegativeKind: HardNegativeKindSchema.optional(),
    contradiction: ContradictionFlagSchema.optional(),
    microExpressions: z.array(MicroExpressionKindSchema).optional(),
    cooldownExpected: z.boolean().optional(),
    visualEvidence: z.object({
      keyframeFiles: z.array(z.string().min(1)).min(1),
      pass1: Pass1VisualObservationSchema,
      pass2: Pass2VisualReviewSchema,
    }),
  })
  .superRefine((window, ctx) => {
    if (window.endMs <= window.startMs) {
      ctx.addIssue({
        code: "custom",
        path: ["endMs"],
        message: "endMs must be greater than startMs",
      });
    }
    if (!window.acceptableStates.includes(window.expectedState)) {
      ctx.addIssue({
        code: "custom",
        path: ["acceptableStates"],
        message: "acceptableStates must include expectedState",
      });
    }
    if (!window.allowedSocialActions.includes(window.expectedSocialAction)) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedSocialActions"],
        message: "allowedSocialActions must include expectedSocialAction",
      });
    }
    for (const action of window.forbiddenSocialActions) {
      if (window.allowedSocialActions.includes(action)) {
        ctx.addIssue({
          code: "custom",
          path: ["forbiddenSocialActions"],
          message: `Action ${action} cannot be both allowed and forbidden`,
        });
      }
    }
  });

export const LabelDisagreementResolutionSchema = z.object({
  windowId: z.string().regex(SLUG_PATTERN),
  pass1Summary: z.string().min(1),
  pass2Summary: z.string().min(1),
  resolution: z.string().min(1),
});

export const SequenceLabelFileSchema = z
  .object({
    version: z.literal(1),
    sequenceId: z.string().regex(SLUG_PATTERN, "sequenceId must match /^[a-z0-9-]+$/"),
    split: EvalSplitSchema,
    ownerActorId: z.string().regex(SLUG_PATTERN, "ownerActorId must match /^[a-z0-9-]+$/"),
    durationMs: z.number().int().positive(),
    summary: z.string().min(1),
    sequenceExpectations: z.object({
      minDirectInquireCount: z.number().int().min(0),
      maxDirectInquireCount: z.number().int().min(0),
      cooldownSuppressedWindows: z.number().int().min(0),
      nonOwnerWindowsIgnored: z.number().int().min(0),
      expectedContradictions: z.array(ContradictionFlagSchema),
    }),
    dialogueTurns: z.array(PairedDialogueTurnSchema),
    windows: z.array(AffectLabelWindowSchema).min(1),
    verification: z.object({
      method: z.literal("two-pass-visual-keyframe-review"),
      frameIntervalS: z.number().finite().positive(),
      totalFramesInspected: z.number().int().positive(),
      windowCount: z.number().int().positive(),
      pass1Pass2AgreementCount: z.number().int().min(0),
      pass1Pass2AgreementRate: z.number().finite().min(0).max(1),
      disagreementsResolved: z.array(LabelDisagreementResolutionSchema),
    }),
  })
  .superRefine((labelFile, ctx) => {
    if (
      labelFile.sequenceExpectations.maxDirectInquireCount <
      labelFile.sequenceExpectations.minDirectInquireCount
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["sequenceExpectations", "maxDirectInquireCount"],
        message: "maxDirectInquireCount must be >= minDirectInquireCount",
      });
    }

    const seenWindowIds = new Set<string>();
    let previousEndMs = 0;
    let agreedCount = 0;

    for (const [index, window] of labelFile.windows.entries()) {
      if (seenWindowIds.has(window.windowId)) {
        ctx.addIssue({
          code: "custom",
          path: ["windows", index, "windowId"],
          message: `Duplicate windowId: ${window.windowId}`,
        });
      }
      seenWindowIds.add(window.windowId);

      if (window.startMs < previousEndMs) {
        ctx.addIssue({
          code: "custom",
          path: ["windows", index, "startMs"],
          message: `Window ${window.windowId} overlaps previous window ending at ${previousEndMs}ms`,
        });
      }
      if (window.endMs > labelFile.durationMs) {
        ctx.addIssue({
          code: "custom",
          path: ["windows", index, "endMs"],
          message: `Window ${window.windowId} ends past sequence durationMs (${labelFile.durationMs}ms)`,
        });
      }
      previousEndMs = window.endMs;
      if (window.visualEvidence.pass2.agreedWithPass1) agreedCount += 1;
    }

    if (labelFile.verification.windowCount !== labelFile.windows.length) {
      ctx.addIssue({
        code: "custom",
        path: ["verification", "windowCount"],
        message: "verification.windowCount must equal windows.length",
      });
    }
    if (labelFile.verification.pass1Pass2AgreementCount !== agreedCount) {
      ctx.addIssue({
        code: "custom",
        path: ["verification", "pass1Pass2AgreementCount"],
        message: `pass1Pass2AgreementCount (${labelFile.verification.pass1Pass2AgreementCount}) must equal actual agreed windows (${agreedCount})`,
      });
    }
  });

export type AffectEvalSource = z.infer<typeof AffectEvalSourceSchema>;
export type SpliceSegment = z.infer<typeof SpliceSegmentSchema>;
export type PairedDialogueTurn = z.infer<typeof PairedDialogueTurnSchema>;
export type SequenceSpec = z.infer<typeof SequenceSpecSchema>;
export type AffectClipsManifest = z.infer<typeof AffectClipsManifestSchema>;
export type AffectLabelWindow = z.infer<typeof AffectLabelWindowSchema>;
export type SequenceLabelFile = z.infer<typeof SequenceLabelFileSchema>;
