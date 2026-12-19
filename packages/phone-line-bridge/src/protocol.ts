import { z } from "zod";

export const VOCALIS_SNI = "vocalis.local" as const;
export const VOCALIS_MDNS_SERVICE = "_skyphone._tcp.local." as const;
export const VOCALIS_DEFAULT_PORT = 8060 as const;
export const VOCALIS_GATEWAY_PATH = "/gateway" as const;

export const VOCALIS_SAMPLE_RATE = 48_000 as const;
export const VOCALIS_CHANNELS = 1 as const;
export const VOCALIS_FRAME_MS = 20 as const;
export const VOCALIS_FRAME_SAMPLES = 960 as const;
export const VOCALIS_FRAME_BYTES = 1920 as const;
export const VOCALIS_DEFAULT_MAX_MESSAGE_BYTES = 65_536 as const;
export const VOCALIS_HARD_MAX_MESSAGE_BYTES = 1_048_576 as const;

export const vocalisUsbAudioStateSchema = z.enum(["idle", "active"]);
export type VocalisUsbAudioState = z.infer<typeof vocalisUsbAudioStateSchema>;

export const vocalisAudioControlSchema = z
  .object({
    playback_volume: z.number().optional(),
    playback_mute: z.boolean().optional(),
    capture_volume: z.number().optional(),
    capture_mute: z.boolean().optional(),
  })
  .passthrough();

export type VocalisAudioControl = z.infer<typeof vocalisAudioControlSchema>;

export const vocalisHelloMessageSchema = z
  .object({
    type: z.literal("hello"),
    format: z.literal("pcm16le"),
    rate: z.number().int().min(8000).max(96_000),
    channels: z.literal(1),
    frame_ms: z.number().int().min(5).max(100),
    state: vocalisUsbAudioStateSchema,
    frame_bytes: z
      .number()
      .int()
      .positive()
      .refine((n) => n % 2 === 0, "frame_bytes must be an even PCM16 byte count")
      .optional(),
    max_message_bytes: z.number().int().min(1024).max(VOCALIS_HARD_MAX_MESSAGE_BYTES).optional(),
    audio_control: vocalisAudioControlSchema.optional(),
  })
  .passthrough();

export type VocalisHelloMessage = z.infer<typeof vocalisHelloMessageSchema>;

export const vocalisStateMessageSchema = z
  .object({
    type: z.literal("state"),
    state: vocalisUsbAudioStateSchema,
  })
  .passthrough();

export type VocalisStateMessage = z.infer<typeof vocalisStateMessageSchema>;

export const vocalisAudioControlMessageSchema = z
  .object({
    type: z.literal("audio_control"),
    audio_control: vocalisAudioControlSchema.optional(),
    playback_volume: z.number().optional(),
    playback_mute: z.boolean().optional(),
    capture_volume: z.number().optional(),
    capture_mute: z.boolean().optional(),
  })
  .passthrough();

export type VocalisAudioControlMessage = z.infer<typeof vocalisAudioControlMessageSchema>;

export type VocalisServerMessage =
  | VocalisHelloMessage
  | VocalisStateMessage
  | VocalisAudioControlMessage
  | { type: string; [key: string]: unknown };

export function parseVocalisServerMessage(rawText: string): VocalisServerMessage {
  const parsed: unknown = JSON.parse(rawText);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Vocalis text frame must be a JSON object");
  }
  const type = (parsed as { type?: unknown }).type;
  if (type === "hello") {
    return vocalisHelloMessageSchema.parse(parsed);
  }
  if (type === "state") {
    return vocalisStateMessageSchema.parse(parsed);
  }
  if (type === "audio_control") {
    return vocalisAudioControlMessageSchema.parse(parsed);
  }
  if (typeof type !== "string" || type.length === 0) {
    throw new Error("Vocalis text frame missing message type");
  }
  return parsed as { type: string; [key: string]: unknown };
}

export const cellularCallStateSchema = z.enum(["idle", "ringing", "dialing", "active", "ended"]);
export type CellularCallState = z.infer<typeof cellularCallStateSchema>;

export const cellularCallDirectionSchema = z.enum(["inbound", "outbound"]);
export type CellularCallDirection = z.infer<typeof cellularCallDirectionSchema>;

export const cellularNativeAudioStatusSchema = z.object({
  mode: z.enum(["priv_app", "shizuku", "unavailable"]),
  available: z.boolean(),
  active: z.boolean(),
  audioBackend: z.enum(["auto", "native", "vocalis"]).optional(),
  reason: z.string().trim().max(240).nullable().optional(),
  txStrategy: z.enum(["usage_media_incall_music", "usage_call_assistant"]).nullable().optional(),
});
export type CellularNativeAudioStatus = z.infer<typeof cellularNativeAudioStatusSchema>;

export const cellularCallStateEventSchema = z.object({
  state: cellularCallStateSchema,
  callId: z.string().trim().min(1).max(128).optional(),
  callerNumber: z.string().trim().min(1).max(64).nullable().optional(),
  direction: cellularCallDirectionSchema.optional(),
  audioBackend: z.enum(["auto", "native", "vocalis"]).optional(),
  nativeAudio: cellularNativeAudioStatusSchema.nullable().optional(),
  timestamp: z.string().optional(),
});

export type CellularCallStateEvent = z.infer<typeof cellularCallStateEventSchema>;

export type VocalisConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type VocalisConnectionHealth = {
  status: VocalisConnectionStatus;
  resolvedIp: string | null;
  port: number | null;
  usingCachedIp: boolean;
  usbAudioState: VocalisUsbAudioState;
  lastHelloAt: string | null;
  reconnectCount: number;
  captureFramesReceived: number;
  playbackFramesSent: number;
  audioControl: VocalisAudioControl | null;
  lastError: string | null;
};
