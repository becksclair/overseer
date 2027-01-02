import { z } from "zod";
import { inOwnTerms } from "./camera-framing.ts";
import { NotNow, Refused } from "./closed-places.ts";
import type { PhoneResult } from "./device-tools.ts";
import type { PhoneFileRow } from "./phone-file-row.ts";
import { isPhoneFile, phoneFileReference } from "./phone-files.ts";
import type { PhotoAction, PhotoAnswer } from "./photo-wire.ts";

const part = z.number().min(0).max(1);
const camera = z
  .enum(["rear", "front"])
  .optional()
  .describe(
    "rear makes the better picture, and whoever is in it usually cannot see the screen. front lets them see themselves. Left out, it stays as it is, or rear if the camera is off.",
  );
const zoom = z
  .number()
  .positive()
  .optional()
  .describe(
    "1 is the normal view, which is a wide lens. Below 1 is wider, if this camera can. At 2 or 3 and more, a phone with a longer lens can use that. Left out, it stays. " +
      "How natural a face looks depends on how far it is from the phone: close to it, the nose and whatever else is nearest come out too wide. So for a portrait or two people, the flattering picture is taken from about two metres with 2x or 3x to fill it. In a small room, with a bigger group or with the phone in the hand, make the best of the space there is.",
  );

export const usePhoneCameraTool = {
  name: "use_phone_camera",
  description:
    "Turn the camera on, switch or zoom it, or turn it off, on the phone that the owner is calling from. The voice on the call then sees its live view. " +
    "forPhoto gets it ready for a photo: until the next one is taken, the phone measures the faces, the tilt and the light, and the voice hears of every change, so that it can direct people who cannot see the screen. The answer has what it measures now. ownSide and wayIn in it are in that person’s own terms, as they look at the camera. " +
    "take_photo turns the camera on by itself.",
  inputSchema: z.strictObject({
    camera: z.enum(["rear", "front", "off"]).optional().describe(camera.description!),
    zoom,
    forPhoto: z.boolean().optional(),
  }),
  validateRawArguments: true,
} as const;

export const takePhotoTool = {
  name: "take_photo",
  description:
    "Take photos with the camera of the phone that the owner is calling from: a quick burst at full quality, after a countdown that people see and hear. It turns the camera on if it is off. " +
    "While it waits for people, and until then, the voice on the call sees the live view, hears what the phone measures and can direct them. " +
    "You get a small copy of each picture, and a sheet with the faces side by side, one row for each picture. Judge with your own eyes which is the best. What the phone measured and its pick only help with that. " +
    "All of them are in the gallery at full quality. finish_photo makes the final picture from the best one. " +
    "What the owner tells you they like or dislike about pictures of them is worth remembering for the next time.",
  inputSchema: z.strictObject({
    camera,
    zoom,
    people: z
      .int()
      .positive()
      .optional()
      .describe(
        "How many are to be in it. The countdown then starts by itself once that many faces are whole in the picture and hold still. Left out, it starts at once.",
      ),
    settleSeconds: z
      .number()
      .min(0)
      .max(30)
      .optional()
      .describe("With people: how long they stand right before the countdown. 3 by default."),
    waitSeconds: z
      .number()
      .min(1)
      .max(120)
      .optional()
      .describe("With people: how long to wait for that before giving up. 60 by default."),
    countdownSeconds: z.int().min(0).max(30).optional().describe("3 by default."),
    shots: z.int().min(1).max(12).optional().describe("5 by default."),
  }),
  validateRawArguments: true,
} as const;

export const finishPhotoTool = {
  name: "finish_photo",
  description:
    "Make the final picture from a photo on the owner's phone: the phone straightens and crops the original at full quality, saves the result in the gallery beside it and changes nothing else. The original stays. The result appears in the conversation, and you see it. " +
    "To straighten, the phone keeps the part that is still whole, and it keeps faces in the picture where it can. Call it again with other values for another version.",
  inputSchema: z.strictObject({
    photo: z
      .string()
      .trim()
      .refine(isPhoneFile)
      .describe('The "phone-file:" reference from take_photo or find_phone_files.'),
    crop: z
      .strictObject({ left: part, top: part, width: part.positive(), height: part.positive() })
      .refine(
        ({ left, top, width, height }) => left + width <= 1.001 && top + height <= 1.001,
        "The crop has to be inside the picture.",
      )
      .optional()
      .describe(
        "The part to keep, in parts of the picture as you see it: 0 is its left and top, 1 its right and bottom. Left out, all of it stays.",
      ),
    straighten: z
      .number()
      .min(-45)
      .max(45)
      .optional()
      .describe(
        "Degrees to turn it clockwise. Left out, the phone corrects the tilt that it measured when it took the photo. 0 leaves it.",
      ),
  }),
  validateRawArguments: true,
} as const;

/** They work the camera of the call that is up. */
export const callCameraTools = [usePhoneCameraTool, takePhotoTool];
export const phonePhotoTools = [...callCameraTools, finishPhotoTool];

export const PROOF_MAX_BYTES = 8_000_000;
const PROOF_NAME = /^(?:\d{1,2}|faces|photo)$/u;

/** The small pictures that a phone sends for a request that waits. They stay in memory for it alone. */
export class PhotoProofs {
  readonly #waiting = new Map<string, { device: string; pictures: Map<string, Uint8Array> }>();

  /** `take` gives one that arrived. `over` has to be called at the end. */
  expect(device: string) {
    const id = crypto.randomUUID();
    const pictures = new Map<string, Uint8Array>();
    this.#waiting.set(id, { device, pictures });
    return {
      id,
      take: (name: string) => pictures.get(name),
      over: () => void this.#waiting.delete(id),
    };
  }

  /** Whether this phone is asked for it now. */
  awaits = (device: string, id: string, name: string) =>
    PROOF_NAME.test(name) && this.#waiting.get(id)?.device === device;

  receive(device: string, id: string, name: string, jpeg: Uint8Array) {
    if (!this.awaits(device, id, name)) return false;
    this.#waiting.get(id)!.pictures.set(name, jpeg);
    return true;
  }
}

/** The connection of the phone at one moment. */
export type PhotoLink = {
  device: string;
  /** The same as long as the connection is. */
  connection: object;
  send(action: PhotoAction): Promise<PhoneResult>;
};
type Step = {
  /** The app that can do it now. It can be another connection after a break, or none during one. */
  link: () => PhotoLink | undefined;
  signal?: AbortSignal;
  /** The voice hears how people stand for this request, until what it returns is called. */
  expects?: (upload: string) => (() => void) | undefined;
  /** Between two tries while the app opens or connects again. */
  pause?: (signal?: AbortSignal) => Promise<void>;
};

/** The app needs some seconds to come on screen and to take the call over. */
const TRIES = 40;
const aMoment = (signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, 500);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

const LOST =
  "The connection to the phone broke off. It may have taken pictures all the same: find_phone_files lists what is new in its gallery.";
const AWAITING_TAP =
  "Android shows the owner a notification first. The camera can turn on once they tap it and Overseer is on screen.";

/**
 * Asks the phone until it has an answer. The same `upload` names the same request, so the phone does
 * not start anew if the question reaches it twice.
 */
async function ask(
  action: PhotoAction,
  { link, signal, pause = aMoment }: Step,
): Promise<PhotoAnswer> {
  let wasSent = false;
  const stop = () => void link()?.send({ kind: "stop_photo" });
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (let tries = 0; tries < TRIES; tries++) {
      signal?.throwIfAborted();
      const phone = link();
      if (phone) {
        const result = await phone.send(action);
        signal?.throwIfAborted();
        const isSame = link()?.connection === phone.connection;
        if (result.photo && result.photo.status !== "opening") return result.photo;
        // The app that answers now is the one that did not know.
        if (!result.photo && isSame) {
          if (!result.uncertain) throw new NotNow(result.message ?? "The phone could not.");
          // Nobody waits for it any more. Left alone, it would go on once Android allows the camera.
          stop();
          throw new NotNow(LOST);
        }
        wasSent ||= result.uncertain === true;
      }
      await pause(signal);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  throw new NotNow(
    wasSent ? LOST : "Overseer did not come on screen on the phone, so its camera is still off.",
  );
}

const picture = (bytes: Uint8Array) => ({
  mimeType: "image/jpeg",
  data: Buffer.from(bytes).toString("base64"),
});
const about = (device: string, file: PhoneFileRow) => ({
  photo: phoneFileReference(device, file),
  name: file.name,
  ...(file.width && file.height && { width: file.width, height: file.height }),
});

export async function usePhoneCamera(
  { forPhoto, ...rest }: z.infer<typeof usePhoneCameraTool.inputSchema>,
  step: Step,
) {
  const upload = crypto.randomUUID();
  const over = step.expects?.(upload);
  let isComing = false;
  try {
    const answer = await ask(
      { kind: "use_camera", upload, ...rest, ...(forPhoto && { setUp: true }) },
      step,
    );
    if (answer.status === "awaiting_tap") return { on: false, why: AWAITING_TAP };
    if (answer.status !== "camera") throw new NotNow("The phone could not.");
    const { status: _, framing, ...state } = answer;
    isComing = state.on && forPhoto === true;
    return { ...state, ...(framing && { framing: inOwnTerms(framing) }) };
  } finally {
    if (!isComing) over?.();
  }
}

export async function takePhoto(
  input: z.infer<typeof takePhotoTool.inputSchema>,
  proofs: PhotoProofs,
  step: Step,
) {
  const device = step.link()?.device;
  if (!device) throw new NotNow("The phone is not connected now.");
  const upload = proofs.expect(device);
  const over = step.expects?.(upload.id);
  try {
    const { camera: facing, zoom: factor, people } = input;
    const answer = await ask(
      {
        kind: "take_photo",
        upload: upload.id,
        ...(facing && { camera: facing }),
        ...(factor && { zoom: factor }),
        ...(people && { people }),
        shots: input.shots ?? 5,
        countdownSeconds: input.countdownSeconds ?? 3,
        settleSeconds: people ? (input.settleSeconds ?? 3) : 0,
        waitSeconds: people ? (input.waitSeconds ?? 60) : 0,
      },
      step,
    );
    switch (answer.status) {
      case "photos": {
        const copies = answer.shots.map((_, index) => upload.take(`${index + 1}`));
        const faces = upload.take("faces");
        const missing = copies.flatMap((copy, index) => (copy ? [] : [index + 1]));
        const images = [...copies, faces].flatMap((copy) => (copy ? [picture(copy)] : []));
        return {
          taken: answer.shots.map(({ file, faces: seen, straightenDegrees }, index) => ({
            number: index + 1,
            ...about(device, file),
            straightenDegrees,
            faces: seen,
          })),
          phonesPick: answer.best,
          ...(missing.length && {
            notSeenHere: missing,
            note: "These did not arrive here. open_phone_file shows one.",
          }),
          ...(images.length && {
            pictures: `${copies.some(Boolean) ? "The photos in this order" : ""}${faces ? `${copies.some(Boolean) ? ", then the" : "The"} sheet of faces: one row for each photo, one column for each person` : ""}.`,
            images,
          }),
        };
      }
      case "not_ready":
        return {
          taken: [],
          why: "Not as many people as asked were whole in the picture in time.",
          now: inOwnTerms(answer.framing),
        };
      case "stopped":
        return { taken: [], why: "It was stopped before the picture." };
      case "awaiting_tap":
        return { taken: [], why: AWAITING_TAP };
      default:
        throw new NotNow("The phone could not.");
    }
  } finally {
    over?.();
    upload.over();
  }
}

/** `send` asks the phone that has the photo, also one whose app is closed. */
export async function finishPhoto(
  { photo, crop, straighten }: z.infer<typeof finishPhotoTool.inputSchema>,
  device: string,
  proofs: PhotoProofs,
  send: (action: PhotoAction) => Promise<PhoneResult>,
) {
  const upload = proofs.expect(device);
  try {
    const { photo: answer, ...failed } = await send({
      kind: "finish_photo",
      upload: upload.id,
      file: photo,
      ...(crop && { crop }),
      ...(straighten !== undefined && { straighten }),
    });
    if (answer?.status !== "photo")
      throw new Refused(
        failed.uncertain
          ? "The phone did not confirm it. The picture may be in its gallery: find_phone_files lists what is new."
          : (failed.message ?? "The phone could not."),
      );
    const seen = upload.take("photo");
    return {
      finished: { ...about(device, answer.file), original: photo },
      straightenedDegrees: answer.straightenedDegrees,
      file: answer.file,
      seen,
      images: seen ? [picture(seen)] : [],
    };
  } finally {
    upload.over();
  }
}
