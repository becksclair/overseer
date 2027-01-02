import { afterEach, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { AndroidHandoffs } from "./android-handoffs.ts";
import { PhotoFramingNotes } from "./camera-framing.ts";
import { toolService } from "./control-service-fixture.ts";
import type { PhoneResult } from "./device-tools.ts";
import { phoneResult } from "./phone-actions.ts";
import { phoneFileReference } from "./phone-files.ts";
import { PhotoProofs, takePhoto, usePhoneCamera, type PhotoLink } from "./phone-photos.ts";
import type { PhotoAction, PhotoAnswer } from "./photo-wire.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const DEVICE = "00000000-0000-4000-8000-000000000001";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const file = (id: number) => ({
  id,
  name: `IMG_${id}.jpg`,
  folder: "Pictures/Overseer",
  type: "image/jpeg",
  bytes: 4_000_000 + id,
  width: 3000,
  height: 4000,
});
const face = { x: 0.4, y: 0.4, faceHeight: 0.2, eyesOpen: 0.9, smile: 0.8, sharpness: 1 };
const framing = {
  camera: "rear",
  zoom: 1,
  picture: "portrait",
  faces: [{ x: 0.9, y: 0.4, faceHeight: 0.2, cutOff: ["right"] }],
  leanDegrees: 4,
  faceLight: 0.3,
  backgroundLight: 0.8,
} as const;
const photos = (shots = 2) => ({
  status: "photos",
  shots: Array.from({ length: shots }, (_, index) => ({
    file: file(index + 1),
    faces: [face],
    straightenDegrees: -2.5,
  })),
  best: 2,
});
const photographed = (answer: unknown): PhoneResult => phoneResult(answer, "take_photo");

/** A phone whose connections give these answers one after the other. */
function phone(answers: (PhoneResult | "gone")[]) {
  const sent: PhotoAction[] = [];
  let connection = {};
  const link = (): PhotoLink => ({
    device: DEVICE,
    connection,
    async send(action) {
      sent.push(action);
      const answer = answers.shift();
      if (answer !== "gone") return answer ?? { status: "unavailable", message: "No more." };
      connection = {};
      return { status: "unavailable", uncertain: true };
    },
  });
  return { sent, link };
}
const noPause = async () => {};

test("an answer of the camera is taken only in its own form", () => {
  expect(photographed(photos())).toMatchObject({
    status: "photography",
    photo: { status: "photos", best: 2 },
  });
  expect(photographed({ status: "unavailable", message: "Locked." })).toEqual({
    status: "unavailable",
    message: "Locked.",
  });
  for (const wrong of [undefined, { status: "opened" }, { status: "photos", shots: [], best: 1 }])
    expect(photographed(wrong)).toMatchObject({ status: "unavailable", uncertain: true });
});

test("a photo asked for while the app opens and connects anew is one request to the phone", async () => {
  const { sent, link } = phone([
    photographed({ status: "opening" }),
    "gone",
    photographed(photos()),
  ]);
  const proofs = new PhotoProofs();
  const result = await takePhoto({ people: 2 }, proofs, { link, pause: noPause });
  expect(result.taken).toHaveLength(2);
  expect(sent).toHaveLength(3);
  expect(new Set(sent.map((action) => "upload" in action && action.upload)).size).toBe(1);
  expect(sent[0]).toMatchObject({
    kind: "take_photo",
    people: 2,
    shots: 5,
    countdownSeconds: 3,
    settleSeconds: 3,
    waitSeconds: 60,
  });
});

test("a phone that did not answer on the same connection is not asked again", async () => {
  const lost: PhoneResult = { status: "unavailable", uncertain: true };
  const { sent, link } = phone([lost, photographed(photos())]);
  await expect(takePhoto({}, new PhotoProofs(), { link, pause: noPause })).rejects.toThrow(
    "find_phone_files",
  );
  expect(sent.map(({ kind }) => kind)).toEqual(["take_photo", "stop_photo"]);
});

test("a camera that nobody waits for any more does not turn on later", async () => {
  // As when Android's question about the camera stays open for longer than the daemon waits.
  const { sent, link } = phone([{ status: "unavailable", uncertain: true }]);
  await expect(usePhoneCamera({ forPhoto: true }, { link, pause: noPause })).rejects.toThrow();
  expect(sent.map(({ kind }) => kind)).toEqual(["use_camera", "stop_photo"]);

  // A phone that said no has nothing left to stop.
  const refuses = phone([photographed({ status: "unavailable", message: "Not allowed." })]);
  await expect(
    usePhoneCamera({ forPhoto: true }, { link: refuses.link, pause: noPause }),
  ).rejects.toThrow("Not allowed.");
  expect(refuses.sent).toHaveLength(1);
});

test("an app that never comes on screen is told as that", async () => {
  const { link } = phone(Array.from({ length: 40 }, () => photographed({ status: "opening" })));
  await expect(takePhoto({}, new PhotoProofs(), { link, pause: noPause })).rejects.toThrow(
    "did not come on screen",
  );
});

test("stopping the request stops the countdown on the phone", async () => {
  const sent: PhotoAction[] = [];
  const answer = Promise.withResolvers<PhoneResult>();
  const connection = {};
  const link = (): PhotoLink => ({
    device: DEVICE,
    connection,
    async send(action) {
      sent.push(action);
      if (action.kind !== "stop_photo") return answer.promise;
      answer.resolve(photographed({ status: "stopped" }));
      return phoneResult({ status: "stopped" }, action.kind);
    },
  });
  const stop = new AbortController();
  const taking = takePhoto({}, new PhotoProofs(), { link, pause: noPause, signal: stop.signal });
  await until(() => sent.length === 1);
  stop.abort();
  await expect(taking).rejects.toThrow();
  expect(sent.map(({ kind }) => kind)).toEqual(["take_photo", "stop_photo"]);
});

test("small pictures are kept only for the phone and the request that wait for them", () => {
  const proofs = new PhotoProofs();
  const upload = proofs.expect(DEVICE);
  expect(proofs.receive("another", upload.id, "1", JPEG)).toBe(false);
  expect(proofs.receive(DEVICE, crypto.randomUUID(), "1", JPEG)).toBe(false);
  expect(proofs.receive(DEVICE, upload.id, "else", JPEG)).toBe(false);
  expect(proofs.receive(DEVICE, upload.id, "1", JPEG)).toBe(true);
  expect(upload.take("1")).toEqual(JPEG);
  upload.over();
  expect(proofs.receive(DEVICE, upload.id, "2", JPEG)).toBe(false);
});

/** The daemon's service with a phone in a call, whose app takes photos. */
async function onCall(answer: (action: PhotoAction, send: Upload) => Promise<object> | object) {
  const notes: { text: string; isCue: boolean }[] = [];
  const told = (isCue: boolean) => (_session: string, text: string) => {
    notes.push({ text, isCue });
    return true;
  };
  const shown: { name: string; bytes: Uint8Array }[] = [];
  const control = toolService(
    {
      photoFraming: new PhotoFramingNotes({
        note: told(false),
        cue: told(true),
        locale: () => "en",
      }),
      showPicture: async (_task, { name, bytes }) => {
        shown.push({ name, bytes });
        return {
          kind: "untrusted",
          source: "local-files",
          data: { shown: [name], onScreen: true },
        };
      },
    },
    "Take a nice one of us.",
  );
  cleanups.push(() => control[Symbol.asyncDispose]());
  const [device] = control.ledger.androidDevices();
  new AndroidHandoffs(control.ledger.database).register(device!.deviceId, "token");
  const client = await control.connect("owner", "android", {
    phoneActions: 1,
    intentActions: 1,
    photoActions: 1,
  });
  const upload: Upload = async (id, name, headers = { "x-fixture-device": "1" }) =>
    (
      await fetch(`http://127.0.0.1:${control.service.port}/v1/phone-photos/${id}/${name}`, {
        method: "POST",
        headers,
        body: JPEG,
      })
    ).status;
  const tell = (type: string, measured: object) =>
    client.socket.send(
      JSON.stringify({
        type,
        sessionId: "owner",
        connectionEpoch: client.connectionEpoch,
        measured,
      }),
    );
  const asked: PhotoAction[] = [];
  client.socket.addEventListener("message", async ({ data }) => {
    const { type, requestId, action } = JSON.parse(String(data));
    if (type !== "phone.action") return;
    asked.push(action);
    const result = await answer(action, upload);
    client.socket.send(
      JSON.stringify({
        type: "phone.result",
        sessionId: "owner",
        connectionEpoch: client.connectionEpoch,
        requestId,
        result,
      }),
    );
  });
  const tools = control.service.bindOperatorTools(
    control.scope("owner"),
    "read-only",
    Promise.resolve(true),
    () => true,
    undefined,
    undefined,
    false,
    true,
  )!;
  const use = (name: string, args: object) =>
    tools.invoke(name, args, { toolCallId: crypto.randomUUID() }) as Promise<any>;
  return { ...control, device: device!.deviceId, asked, notes, shown, tell, tools, use };
}
const uploadOf = (action: PhotoAction) => ("upload" in action ? action.upload : "");
type Upload = (id: string, name: string, headers?: Record<string, string>) => Promise<number>;

test("the assistant can turn on the live view for the owner without taking a photo", async () => {
  const call = await onCall(async () => ({ status: "camera", on: true, camera: "front" }));
  expect(call.service.conversationDeviceContext("owner")).toContain("use_phone_camera");
  const live = await call.use("use_phone_camera", { camera: "front" });
  expect(live.data).toMatchObject({ on: true, camera: "front" });
  expect(call.asked).toEqual([expect.objectContaining({ kind: "use_camera", camera: "front" })]);
});

test("a photo on a call comes back with its small copies, and its final version is shown", async () => {
  const uploads: number[] = [];
  const call = await onCall(async (action, upload) => {
    if (action.kind === "take_photo") {
      for (const name of ["1", "2", "faces"]) uploads.push(await upload(action.upload, name));
      // Neither a stranger nor another request can put a picture among them.
      uploads.push(await upload(action.upload, "1", {}));
      uploads.push(await upload(crypto.randomUUID(), "1"));
      return photos();
    }
    if (action.kind === "finish_photo") uploads.push(await upload(action.upload, "photo"));
    return { status: "photo", file: file(9), straightenedDegrees: -2.5 };
  });
  expect(call.service.conversationDeviceContext("owner")).toContain("take_photo");

  const taken = await call.use("take_photo", { people: 2, camera: "rear", countdownSeconds: 5 });
  expect(uploads).toEqual([204, 204, 204, 403, 404]);
  expect(call.asked[0]).toMatchObject({ camera: "rear", people: 2, countdownSeconds: 5 });
  expect(taken).toMatchObject({ kind: "untrusted", source: "phone_files" });
  expect(taken.data).toMatchObject({
    phonesPick: 2,
    taken: [
      { number: 1, name: "IMG_1.jpg", width: 3000, height: 4000, straightenDegrees: -2.5 },
      { number: 2 },
    ],
  });
  expect(taken.data.images).toHaveLength(3);
  expect(taken.data).not.toHaveProperty("notSeenHere");

  const photo = taken.data.taken[1].photo as string;
  expect(photo).toStartWith(`phone-file:${call.device}/2/`);
  const crop = { left: 0.1, top: 0.1, width: 0.8, height: 0.8 };
  const finished = await call.use("finish_photo", { photo, crop });
  expect(call.asked[1]).toMatchObject({ kind: "finish_photo", file: photo, crop });
  expect(call.asked[1]).not.toHaveProperty("straighten");
  expect(finished.data).toMatchObject({
    finished: { name: "IMG_9.jpg", original: photo },
    shown: true,
    onScreen: true,
  });
  expect(finished.data.images).toHaveLength(1);
  expect(call.shown).toEqual([{ name: "IMG_9.jpg", bytes: JPEG }]);

  const outside = { photo, crop: { left: 0.5, top: 0, width: 0.6, height: 1 } };
  expect(await call.use("finish_photo", outside)).toMatchObject({ kind: "denied" });
  expect(call.asked).toHaveLength(2);
});

test("a copy that did not arrive is named, and the photos are still there", async () => {
  const call = await onCall(async (action, upload) => {
    if (action.kind === "take_photo") await upload(action.upload, "2");
    return photos();
  });
  const { data } = await call.use("take_photo", {});
  expect(data).toMatchObject({ notSeenHere: [1], taken: [{ number: 1 }, { number: 2 }] });
  expect(data.images).toHaveLength(1);
});

test("the voice hears how they stand from the request to the picture, and not after it", async () => {
  const answer = Promise.withResolvers<object>();
  const call = await onCall(() => answer.promise);
  const taking = call.use("take_photo", { people: 1 });
  await until(() => call.asked.length === 1);
  call.tell("camera.framing", framing);
  call.tell("camera.countdown", { seconds: 3 });
  const upload = uploadOf(call.asked[0]!);
  call.tell("camera.taken", { upload, shots: 5 });
  await until(() => call.notes.length === 4);
  // The measurements are for her to know, and the turn after them for her to speak.
  expect(call.notes.map(({ isCue }) => isCue)).toEqual([false, true, false, true]);
  expect(call.notes[0]!.text).toContain('"wayIn":"to their own right"');
  // People come closer to look at the result.
  call.tell("camera.framing", framing);
  answer.resolve({ status: "not_ready", framing });
  expect((await taking).data).toMatchObject({
    taken: [],
    now: { ...framing, faces: [{ ...framing.faces[0], wayIn: "to their own right" }] },
  });
  expect(call.notes).toHaveLength(4);
});

test("a phone that refuses says why", async () => {
  const why = "The phone locked, pausing the camera. No picture was taken.";
  const call = await onCall(() => ({ status: "unavailable", message: why }) satisfies PhotoAnswer);
  expect(await call.use("take_photo", {})).toEqual({ kind: "denied", reason: why });
  expect(await call.use("use_phone_camera", { forPhoto: true })).toEqual({
    kind: "denied",
    reason: why,
  });
});

test("without a picture to come she hears no more, until another request", async () => {
  const why = "The camera stopped. No picture was taken.";
  let result: object = { status: "not_ready", framing };
  const call = await onCall(() => result);
  /** What the phone still tells arrives before the answer to a request after it. */
  const tellsInVain = async () => {
    call.tell("camera.framing", framing);
    const asked = call.asked.length;
    await call.use("finish_photo", { photo: phoneFileReference(call.device, file(1)) });
    expect(call.asked).toHaveLength(asked + 1);
    expect(call.notes).toEqual([]);
  };
  await call.use("take_photo", { people: 2 });
  await tellsInVain();
  result = { status: "unavailable", message: why };
  await call.use("take_photo", { people: 2 });
  await tellsInVain();
  await call.use("use_phone_camera", { forPhoto: true });
  await tellsInVain();

  result = { status: "camera", on: true };
  await call.use("use_phone_camera", { forPhoto: true });
  call.tell("camera.framing", framing);
  await until(() => call.notes.length === 2);
});

test("the pictures of one request do not end the directions for the next", async () => {
  const burst = Promise.withResolvers<object>();
  const call = await onCall((action) =>
    action.kind === "take_photo" ? burst.promise : { status: "camera", on: true },
  );
  const first = call.use("take_photo", {});
  await until(() => call.asked.length === 1);
  const upload = uploadOf(call.asked[0]!);
  // "And another one!", while the first is still on its way.
  await call.use("use_phone_camera", { forPhoto: true });
  call.tell("camera.taken", { upload, shots: 2 });
  burst.resolve(photos());
  expect((await first).data.taken).toHaveLength(2);
  call.tell("camera.framing", framing);
  await until(() => call.notes.length === 3);
  expect(call.notes.map(({ isCue }) => isCue)).toEqual([false, false, true]);
});
