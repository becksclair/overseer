import { z } from "zod";
import { phoneFileRow } from "./phone-file-row.ts";

/** Parts of the picture, from 0 at its left and top to 1 at its right and bottom. */
export type PhotoCrop = { left: number; top: number; width: number; height: number };

/** What a phone or tablet does with its camera. `upload` names where its small pictures go. */
export type PhotoAction =
  | {
      kind: "use_camera";
      upload: string;
      camera?: "rear" | "front" | "off";
      zoom?: number;
      /** Measure how people stand, for a picture that comes soon. */
      setUp?: boolean;
    }
  | {
      kind: "take_photo";
      upload: string;
      camera?: "rear" | "front";
      zoom?: number;
      shots: number;
      countdownSeconds: number;
      /** How many have to be whole in the picture first. Without it the countdown starts at once. */
      people?: number;
      settleSeconds: number;
      waitSeconds: number;
    }
  | { kind: "stop_photo" }
  | {
      kind: "finish_photo";
      upload: string;
      file: string;
      crop?: PhotoCrop;
      /** Clockwise. Without it, what the phone measured when it took the picture. */
      straighten?: number;
    };

const PHOTO_KINDS = ["use_camera", "take_photo", "stop_photo", "finish_photo"] as const;
export const isPhotoKind = (kind: string): kind is PhotoAction["kind"] =>
  (PHOTO_KINDS as readonly string[]).includes(kind);

const part = z.number();
const face = z.object({
  x: part,
  y: part,
  /** Of the height of the picture. */
  faceHeight: part,
  cutOff: z.array(z.enum(["left", "right", "top", "bottom"])).optional(),
});
/** What the phone measures in the picture that its camera would take now. */
export const photoFraming = z.object({
  camera: z.enum(["rear", "front"]),
  zoom: part,
  picture: z.enum(["portrait", "landscape"]),
  faces: z.array(face),
  /** Unknown while it lies flat. */
  leanDegrees: part.optional(),
  lensPitchDegrees: part.optional(),
  faceLight: part.optional(),
  backgroundLight: part.optional(),
});
export type PhotoFraming = z.infer<typeof photoFraming>;

const shot = z.object({
  file: phoneFileRow,
  faces: z.array(
    face.extend({
      eyesOpen: part.optional(),
      smile: part.optional(),
      /** Beside the sharpest face of them all. */
      sharpness: part.optional(),
    }),
  ),
  straightenDegrees: part,
});

export const photoAnswer = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("camera"),
    on: z.boolean(),
    camera: z.enum(["rear", "front"]).optional(),
    zoom: part.optional(),
    framing: photoFraming.optional(),
  }),
  /** The app comes on screen first, which can mean another connection. */
  z.object({ status: z.literal("opening") }),
  z.object({ status: z.literal("awaiting_tap"), message: z.string().optional() }),
  z.object({ status: z.literal("photos"), shots: z.array(shot).min(1), best: z.int().positive() }),
  z.object({ status: z.literal("not_ready"), framing: photoFraming }),
  z.object({ status: z.literal("stopped") }),
  z.object({ status: z.literal("nothing_to_stop") }),
  z.object({
    status: z.literal("photo"),
    file: phoneFileRow,
    straightenedDegrees: part,
  }),
  z.object({ status: z.literal("unavailable"), message: z.string() }),
]);
export type PhotoAnswer = z.infer<typeof photoAnswer>;

/** What a phone tells by itself while its camera is on. */
export const cameraReport = z.discriminatedUnion("type", [
  z.object({ type: z.literal("camera.framing"), measured: photoFraming }),
  z.object({ type: z.literal("camera.countdown"), measured: z.object({ seconds: part }) }),
  z.object({
    type: z.literal("camera.taken"),
    /** `upload` is that of the request that the pictures belong to. */
    measured: z.object({ upload: z.string(), shots: z.int().positive() }),
  }),
]);
export type CameraReport = z.infer<typeof cameraReport>;
