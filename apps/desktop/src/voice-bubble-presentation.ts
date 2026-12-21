import type { VoiceOrbActivity, VoiceOrbAudioBands } from "@overseer/ui";

export interface VoiceBubblePresentation {
  epoch: number;
  activity: VoiceOrbActivity;
  text: string;
  working?: boolean;
  audio: VoiceOrbAudioBands;
  analysisMode?: boolean;
}

const activities = new Set<VoiceOrbActivity>([
  "idle",
  "listening",
  "thinking",
  "speaking",
  "standby",
]);

export function parseVoiceBubblePresentation(
  input: unknown,
  expectedEpoch: number,
  active: boolean,
): VoiceBubblePresentation | undefined {
  if (!active || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const presentation = input as Partial<VoiceBubblePresentation>;
  const audio = presentation.audio;
  if (
    presentation.epoch !== expectedEpoch ||
    !presentation.activity ||
    !activities.has(presentation.activity) ||
    typeof presentation.text !== "string" ||
    presentation.text.length > 2048 ||
    (presentation.working !== undefined && typeof presentation.working !== "boolean") ||
    (presentation.analysisMode !== undefined && typeof presentation.analysisMode !== "boolean") ||
    !audio ||
    ![audio.low, audio.mid, audio.high, audio.overall].every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1,
    )
  )
    return undefined;
  return presentation as VoiceBubblePresentation;
}
