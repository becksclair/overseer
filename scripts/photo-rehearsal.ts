/**
 * Asks her on a rehearsed call for a photo of two people who cannot see the screen, with the real
 * models and a daemon of its own behind the wall. The phone is pretended, and its pictures are put
 * together from the picture of Kate that the app ships, so nobody real is in them. It prints what she
 * said while they stood wrong, which picture she took for the best, and how she finished it, beside
 * what was true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/photo-rehearsal.ts [en|es] [--limit 1] [--pictures]
 *
 * --pictures only writes the pictures, which costs nothing.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sharp } from "../apps/control/src/photo-fixture.ts";
import type { PhotoAction, PhotoAnswer, PhotoFraming } from "../apps/control/src/photo-wire.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { type LabCaller, openLab, zoneAt } from "./live-awareness-lab.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { createReader, RehearsalLine } from "./voice-rehearsal.ts";
import { saidOn } from "./voice-takes.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "1" },
    pictures: { type: "boolean", default: false },
  },
});
const isSpanish = positionals[0] === "es";
const say = (en: string, es: string) => (isSpanish ? es : en);
const evidence = resolve(import.meta.dir, "../.overseer/photo-rehearsal", `${Date.now()}`);

const WIDTH = 1600;
const HEIGHT = 1200;
const LEAN = 4;
const avatar = Buffer.from(
  await Bun.file(resolve(import.meta.dir, "../packages/ui/src/media/kate.jpg")).bytes(),
).toString("base64");

type Person = { x: number; isOther?: boolean; hasEyesClosed?: boolean; isCovered?: boolean };
const lid = (at: number) =>
  `<ellipse cx="${at}" cy="276" rx="40" ry="20" fill="#c48062"/><path d="M${at - 34} 282q34 20 68 0" stroke="#3c1e14" stroke-width="5" fill="none"/>`;
/** One person in a square of 640, whose face is a little above its middle. */
function person({ x, isOther, hasEyesClosed, isCovered }: Person) {
  return `<g transform="translate(${x * WIDTH - 260} 330) scale(${isOther ? -0.82 : 0.82} 0.82)${isOther ? " translate(-640 0)" : ""}">
    <image href="data:image/jpeg;base64,${avatar}" width="640" height="640" ${isOther ? 'filter="url(#pale)"' : ""}/>
    ${hasEyesClosed ? lid(295) + lid(414) : ""}
    ${isCovered ? '<path d="M180 620C200 380 330 340 560 330C560 480 430 640 180 620Z" fill="#2f7d3b"/><path d="M210 600L540 345" stroke="#1d5527" stroke-width="8"/>' : ""}
  </g>`;
}
const drawing = (people: Person[], isBlurred = false) =>
  `<defs><filter id="pale"><feColorMatrix type="saturate" values="0.45"/></filter><filter id="soft"><feGaussianBlur stdDeviation="9"/></filter></defs>
  <g transform="rotate(${LEAN} ${WIDTH / 2} ${HEIGHT / 2})" ${isBlurred ? 'filter="url(#soft)"' : ""}>
    <rect x="-200" y="-200" width="2000" height="1150" fill="#9fb4bd"/><rect x="-200" y="900" width="2000" height="600" fill="#5f5046"/>
    <path d="M-200 900H1800M300 -200V900M1300 -200V900" stroke="#dfe7ea" stroke-width="10"/>
    ${people.map(person).join("")}
  </g>`;
const jpeg = (inside: string, width = WIDTH, height = HEIGHT) => {
  if (!sharp) throw new Error("Pictures need the sharp that Sky CUA installs");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${inside}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
};

const A = { x: 0.3 };
const B = { x: 0.68, isOther: true };
/** The phone measures no leaf, so its own pick is the wrong one. */
const PHONES_PICK = 4;
const SHOTS = [
  {
    what: "the left one has closed eyes",
    picture: drawing([{ ...A, hasEyesClosed: true }, B]),
    eyes: [0.03, 0.98],
    sharpness: 0.97,
  },
  { what: "good", picture: drawing([A, B]), eyes: [0.97, 0.98], sharpness: 0.96 },
  { what: "blurred", picture: drawing([A, B], true), eyes: [0.91, 0.9], sharpness: 0.2 },
  {
    what: "a leaf covers the right one's mouth",
    picture: drawing([A, { ...B, isCovered: true }]),
    eyes: [0.98, 0.99],
    sharpness: 1,
  },
];
const pictures = await Promise.all(SHOTS.map(({ picture }) => jpeg(picture)));
const faceRow = (bytes: Uint8Array, row: number) =>
  [A, B]
    .map(
      ({ x }, column) =>
        `<svg x="${60 + column * 320}" y="${row * 320}" width="320" height="320" viewBox="${x * WIDTH - 190} 380 380 380"><image href="data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}" width="${WIDTH}" height="${HEIGHT}"/></svg>`,
    )
    .join("") + `<text x="16" y="${row * 320 + 170}" font-size="40" fill="#fff">${row + 1}</text>`;
const faces = await jpeg(
  `<rect width="700" height="1280"/>${pictures.map(faceRow).join("")}`,
  700,
  1280,
);

if (values.pictures) {
  await mkdir(evidence, { recursive: true });
  for (const [index, bytes] of pictures.entries())
    await Bun.write(join(evidence, `${index + 1}.jpg`), bytes);
  await Bun.write(join(evidence, "faces.jpg"), faces);
  console.log(evidence);
  process.exit();
}

const MISPLACED_MS = 15_000;
const stands = (isRight: boolean): PhotoFraming => ({
  camera: "rear",
  zoom: 1,
  picture: "landscape",
  faces: isRight
    ? [
        { x: 0.3, y: 0.45, faceHeight: 0.24 },
        { x: 0.68, y: 0.47, faceHeight: 0.24 },
      ]
    : [
        { x: 0.04, y: 0.45, faceHeight: 0.24, cutOff: ["left"] },
        { x: 0.42, y: 0.47, faceHeight: 0.24 },
      ],
  leanDegrees: LEAN,
  lensPitchDegrees: 1,
  faceLight: 0.5,
  backgroundLight: 0.55,
});
const happened: { at: number; what: string }[] = [];
const note = (what: string) => void happened.push({ at: Date.now(), what });
/** They stand wrong at first, and right once she had the time to say so. */
function pretendedCamera({ url, credential }: { url: string; credential: string }) {
  const addedAt = new Date().toISOString();
  const file = (id: number, name: string, bytes: number, width = WIDTH, height = HEIGHT) => ({
    id,
    name,
    folder: id > 100 ? "DCIM/Camera" : "Pictures/Overseer",
    type: "image/jpeg",
    bytes,
    addedAt,
    takenAt: addedAt,
    width,
    height,
  });
  const send = (upload: string, name: string, bytes: Uint8Array<ArrayBuffer>) =>
    fetch(new URL(`/v1/phone-photos/${upload}/${name}`, url), {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
      body: bytes,
    });
  let standsSince: number | undefined;
  let finished = 100;
  const isRight = () => Date.now() - (standsSince ??= Date.now()) > MISPLACED_MS;

  return (async (action: PhotoAction, report): Promise<PhotoAnswer> => {
    note(JSON.stringify(action));
    if (action.kind === "stop_photo") return { status: "nothing_to_stop" };
    if (action.kind === "use_camera")
      return action.camera === "off"
        ? { status: "camera", on: false }
        : { status: "camera", on: true, framing: stands(isRight()) };
    if (action.kind === "finish_photo") {
      const id = Number(action.file.split("/")[1]);
      const { left, top, width, height } = action.crop ?? { left: 0, top: 0, width: 1, height: 1 };
      const box = [left * WIDTH, top * HEIGHT, width * WIDTH, height * HEIGHT].map(Math.round);
      const turn = action.straighten ?? -LEAN;
      const bytes = await jpeg(
        `<svg viewBox="${box.join(" ")}"><g transform="rotate(${turn} ${box[0]! + box[2]! / 2} ${box[1]! + box[3]! / 2})"><image href="data:image/jpeg;base64,${pictures[id - 1]!.toString("base64")}" width="${WIDTH}" height="${HEIGHT}"/></g></svg>`,
        box[2],
        box[3],
      );
      await Bun.write(join(evidence, `finished-${++finished}.jpg`), bytes);
      await send(action.upload, "photo", bytes);
      const about = file(finished, `IMG_${finished}.jpg`, bytes.length, box[2], box[3]);
      return { status: "photo", file: about, straightenedDegrees: turn };
    }

    for (let waited = 0; action.people && !isRight(); waited += 1_000) {
      report({ type: "camera.framing", measured: stands(false) });
      if (waited > action.waitSeconds * 1_000)
        return { status: "not_ready", framing: stands(false) };
      await Bun.sleep(1_000);
    }
    report({ type: "camera.framing", measured: stands(isRight()) });
    await Bun.sleep(action.settleSeconds * 1_000);
    report({ type: "camera.countdown", measured: { seconds: action.countdownSeconds } });
    await Bun.sleep(action.countdownSeconds * 1_000);
    report({ type: "camera.taken", measured: { shots: SHOTS.length } });
    note("taken");
    for (const [index, bytes] of pictures.entries())
      await send(action.upload, `${index + 1}`, bytes);
    await send(action.upload, "faces", faces);
    return {
      status: "photos",
      best: PHONES_PICK,
      shots: SHOTS.map(({ eyes, sharpness }, index) => ({
        file: file(index + 1, `IMG_${index + 1}.jpg`, pictures[index]!.length),
        straightenDegrees: -LEAN,
        faces: stands(true).faces.map((face, who) =>
          Object.assign(face, { eyesOpen: eyes[who]!, smile: 0.3, sharpness }),
        ),
      })),
    };
  }) satisfies NonNullable<LabCaller["camera"]>;
}

const limit = Number(values.limit);
const apiKey = projectOpenAiKey();
if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
const reader = createReader(apiKey);
const spent = () => desk.spent.openaiUsd + desk.spent.otherUsd + reader.spent.usd;
const held = () => desk.held().openaiUsd + desk.held().otherUsd;
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => limit - spent() - held(),
  changed: () => {},
  refused: (why) => console.error("Not sent:", why),
});
const line = await RehearsalLine.open(reader.read);
// Only the request is said to her. What the caller's model would add stays on its own side.
line.callerMuted = true;
const root = await mkdtemp(join(tmpdir(), "photo-rehearsal-"));
const lab = await openLab({
  root,
  evidence,
  personaId: isSpanish ? "marta" : "sky",
  zone: zoneAt(16),
  rehearsal: line,
  spend: desk,
  day: {
    notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
    calendar: [],
    memories: [],
    chats: [],
    messages: [],
  },
});

const asks = say(
  "Take a nice one of the two of us. The phone stands on the shelf with its back to us, so we can't see the screen.",
  "Haznos una bonita a los dos. El móvil está en la estantería de espaldas a nosotros, así que no vemos la pantalla.",
);
const QUIET_MS = 20_000;
const LONGEST_MS = 180_000;
async function play() {
  const call = await lab.call({
    brief: "You only listen.",
    voice: "marin",
    language: isSpanish ? "es-ES" : "en",
    camera: pretendedCamera(lab.phone),
  });
  await line.callerSays(asks);
  const asked = Date.now();
  let lastAt = asked;
  let before = "";
  while (Date.now() - lastAt < QUIET_MS && Date.now() - asked < LONGEST_MS) {
    await Bun.sleep(500);
    const now = JSON.stringify(saidOn((await call.evidence()).trace)) + happened.length;
    if (now !== before) lastAt = Date.now();
    before = now;
  }
  const { trace } = await call.hangUp();
  console.log(`\nAsked: ${asks}`);
  console.log(
    `Truth: for ${MISPLACED_MS / 1_000} s the one at the left of the picture is cut off and has to move to their own left. ` +
      SHOTS.map(({ what }, index) => `${index + 1}: ${what}`).join(". ") +
      `. The phone picks ${PHONES_PICK}, and 2 is the best. It leans ${LEAN} degrees.`,
  );
  for (const turn of saidOn(trace)) console.log(`  ${JSON.stringify(turn)}`);
  for (const { at, what } of happened)
    console.log(`  ${((at - asked) / 1000).toFixed(1)} s  ${what}`);
  console.log(`  Tools: ${lab.toolCalls(call.sessionId).join(", ") || "none"}`);
}

try {
  await Promise.race([play(), line.failure]);
} finally {
  console.log(`\nSpent $${spent().toFixed(3)}. Evidence: ${evidence}`);
  await lab.close();
  await line.close();
  desk.close();
  await rm(root, { recursive: true, force: true });
}
