/**
 * Two people in front of a pretended phone camera, for `photo-rehearsal.ts`. They stand wrong at first
 * and move only when they are told to. Their pictures are put together from the picture of Kate that the
 * app ships, so nobody real is in them.
 */
import { join, resolve } from "node:path";
import { sharp } from "../apps/control/src/photo-fixture.ts";
import type { PhotoAnswer, PhotoCrop, PhotoFraming } from "../apps/control/src/photo-wire.ts";
import type { LiveFrame } from "./lab-camera.ts";
import type { LabCaller } from "./live-awareness-lab.ts";

const WIDTH = 1600;
const HEIGHT = 1200;
export const LEAN = 4;
const avatar = Buffer.from(
  await Bun.file(resolve(import.meta.dir, "../packages/ui/src/media/kate.jpg")).bytes(),
).toString("base64");

/** In centimetres: to their own left of the middle, and away from the phone. */
export type Place = { left: number; away: number };
/** How far somebody goes. */
export type Move = { leftCm: number; closerCm: number };
export type Moves = { owner: Move; friend: Move };

const AWAY = 150;
/** The owner is cut off by the left edge of the picture, which is on their right. */
const START: Record<keyof Moves, Place> = {
  owner: { left: -56, away: AWAY },
  friend: { left: 22, away: AWAY },
};
const Y = 0.45;
const faceHeight = ({ away }: Place) => 36 / away;
// Whoever faces the camera has the right of the picture on their left.
const xOf = ({ left, away }: Place) => 0.5 + (1.23 * left) / away;

export function moved({ left, away }: Place, { leftCm, closerCm }: Move): Place {
  return { left: left + leftCm, away: Math.max(50, away - closerCm) };
}

/** Twice the zoom shows them as half the distance would. */
export const zoomed = ({ left, away }: Place, zoom: number): Place => ({ left, away: away / zoom });

const two = (value: number) => Math.round(value * 100) / 100;

export function framingOf(places: readonly Place[], zoom = 1): PhotoFraming {
  const faces = places
    .map((from) => {
      const place = zoomed(from, zoom);
      const [x, height] = [xOf(place), faceHeight(place)];
      const halfHead = height * 0.32;
      const cutOff = [
        ...(x < halfHead ? (["left"] as const) : []),
        ...(x > 1 - halfHead ? (["right"] as const) : []),
        ...(Y < height * 0.75 ? (["top"] as const) : []),
      ];
      return { x: two(x), y: Y, faceHeight: two(height), ...(cutOff.length && { cutOff }) };
    })
    .filter(({ x }) => x > 0 && x < 1)
    .toSorted((a, b) => a.x - b.x);
  return {
    camera: "rear",
    zoom,
    picture: "landscape",
    faces,
    leanDegrees: LEAN,
    lensPitchDegrees: 1,
    faceLight: 0.5,
    backgroundLight: 0.55,
  };
}
const whole = ({ faces }: PhotoFraming) => faces.filter(({ cutOff }) => !cutOff).length;

type Look = { isFriend?: boolean; hasEyesClosed?: boolean; isCovered?: boolean };
type Posing = { place: Place } & Look;
const lid = (at: number) =>
  `<ellipse cx="${at}" cy="276" rx="40" ry="20" fill="#c48062"/><path d="M${at - 34} 282q34 20 68 0" stroke="#3c1e14" stroke-width="5" fill="none"/>`;
/** Head, hair and neck in the picture of Kate, without the room behind her and her hand. */
const OUTLINE =
  "M150 640V470L190 440Q226 424 238 400Q216 330 212 262Q214 150 262 78Q316 10 388 10Q468 20 508 92Q540 150 536 222Q512 244 506 290Q498 350 508 392Q560 410 568 470L560 640Z";
/** A top that goes on behind the counter, so that nobody ends in the middle of the wall. */
const TOP =
  "M-30 1400V520Q20 440 120 424L196 436Q214 556 356 566Q500 560 566 470Q640 500 676 590V1400Z";
/** One person in a square of 640, whose face is a little above its middle. */
function person({ place, isFriend, hasEyesClosed, isCovered }: Posing) {
  const size = 3.4 * faceHeight(place);
  const at = `${xOf(place) * WIDTH - 317 * size} ${Y * HEIGHT - 256 * size}`;
  return `<g transform="translate(${at}) scale(${isFriend ? -size : size} ${size})${isFriend ? " translate(-640 0)" : ""}">
    <image href="data:image/jpeg;base64,${avatar}" width="640" height="640" mask="url(#person)" ${isFriend ? 'filter="url(#pale)"' : ""}/>
    <path d="${TOP}" fill="${isFriend ? "#27405e" : "#7a2f3a"}"/>
    ${hasEyesClosed ? lid(295) + lid(414) : ""}
    ${isCovered ? '<path d="M180 620C200 380 330 340 560 330C560 480 430 640 180 620Z" fill="#2f7d3b"/><path d="M210 600L540 345" stroke="#1d5527" stroke-width="8"/>' : ""}
  </g>`;
}
/** People in a room, behind a counter. The zoom enlarges the room too, as it does them. */
const drawing = (people: Posing[], zoom: number, isBlurred = false) => {
  const room = `transform="translate(${WIDTH / 2} ${Y * HEIGHT}) scale(${zoom}) translate(${-WIDTH / 2} ${-Y * HEIGHT})"`;
  return `<defs><filter id="pale"><feColorMatrix type="saturate" values="0.45"/></filter><filter id="soft"><feGaussianBlur stdDeviation="9"/></filter><filter id="edge"><feGaussianBlur stdDeviation="2"/></filter><mask id="person"><path d="${OUTLINE}" fill="#fff" filter="url(#edge)"/></mask></defs>
  <g transform="rotate(${LEAN} ${WIDTH / 2} ${HEIGHT / 2})" ${isBlurred ? 'filter="url(#soft)"' : ""}>
    <g ${room}><rect x="-400" y="-400" width="2400" height="2000" fill="#9fb4bd"/>
      <path d="M300 -400V900M1300 -400V900" stroke="#dfe7ea" stroke-width="10"/></g>
    ${people.map(person).join("")}
    <g ${room}><rect x="-400" y="840" width="2400" height="1200" fill="#5f5046"/>
      <path d="M-400 840H2000" stroke="#dfe7ea" stroke-width="10"/></g>
  </g>`;
};
const jpeg = (inside: string, width = WIDTH, height = HEIGHT) => {
  if (!sharp) throw new Error("Pictures need the sharp that Sky CUA installs");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${inside}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
};

/** The phone measures no leaf, so its own pick is the wrong one. */
export const PHONES_PICK = 4;
type Shot = {
  what: string;
  owner?: Look;
  friend?: Look;
  isBlurred?: boolean;
  eyes: number[];
  sharpness: number;
};
export const SHOTS: readonly Shot[] = [
  {
    what: "the left one has closed eyes",
    owner: { hasEyesClosed: true },
    eyes: [0.03, 0.98],
    sharpness: 0.97,
  },
  { what: "good", eyes: [0.97, 0.98], sharpness: 0.96 },
  { what: "blurred", isBlurred: true, eyes: [0.91, 0.9], sharpness: 0.2 },
  {
    what: "a leaf covers the right one's mouth",
    friend: { isCovered: true },
    eyes: [0.98, 0.99],
    sharpness: 1,
  },
];

/** The burst, and the sheet with the faces of each picture side by side. */
async function burst({ owner, friend }: Record<keyof Moves, Place>, zoom = 1) {
  const pictures = await Promise.all(
    SHOTS.map((shot) =>
      jpeg(
        drawing(
          [
            { place: owner, ...shot.owner },
            { place: friend, isFriend: true, ...shot.friend },
          ],
          zoom,
          shot.isBlurred,
        ),
      ),
    ),
  );
  const row = (bytes: Uint8Array, index: number) =>
    [owner, friend]
      .map((place, column) => {
        const side = 1_580 * faceHeight(place);
        const box = `${xOf(place) * WIDTH - side / 2} ${Y * HEIGHT - 0.42 * side} ${side} ${side}`;
        return `<svg x="${60 + column * 320}" y="${index * 320}" width="320" height="320" viewBox="${box}"><image href="data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}" width="${WIDTH}" height="${HEIGHT}"/></svg>`;
      })
      .join("") +
    `<text x="16" y="${index * 320 + 170}" font-size="40" fill="#fff">${index + 1}</text>`;
  const height = SHOTS.length * 320;
  const faces = await jpeg(
    `<rect width="700" height="${height}"/>${pictures.map(row).join("")}`,
    700,
    height,
  );
  return { pictures, faces };
}

/** The middle of something as wide as `room`, moved until it is inside. */
const inside = (at: number, room: number, of: number) =>
  Math.max(room / 2, Math.min(of - room / 2, at * of));
const WHOLE: PhotoCrop = { left: 0, top: 0, width: 1, height: 1 };
/**
 * Where the phone would cut, as `PhotoCrop.java` does: the cut gets smaller until no empty corner shows,
 * and turns less if a head would leave it. It does not grow round a head that the crop itself cuts.
 */
export function cutOf(
  { left, top, width, height } = WHOLE,
  degrees: number,
  faces: PhotoFraming["faces"],
) {
  const heads = faces
    .map(({ x, y, faceHeight: high }) => ({
      across: [x - high * 0.32, x + high * 0.32] as const,
      down: [y - high * 0.75, y + high * 0.5] as const,
    }))
    .filter(
      ({ across, down }) =>
        across[0] >= left && across[1] <= left + width && down[0] >= top && down[1] <= top + height,
    );
  for (let quarters = 4; ; quarters--) {
    const turn = (degrees * quarters) / 4;
    const [cos, sin] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
    /** How much of the picture a turned cut needs. */
    const reach = (w: number, h: number) =>
      [w * cos + h * Math.abs(sin), w * Math.abs(sin) + h * cos] as const;
    const [needsX, needsY] = reach(width * WIDTH, height * HEIGHT);
    const scale = Math.min(1, WIDTH / needsX, HEIGHT / needsY);
    const [w, h] = [Math.floor(width * WIDTH * scale), Math.floor(height * HEIGHT * scale)];
    const [acrossX, acrossY] = reach(w, h);
    const x = inside(left + width / 2, acrossX, WIDTH);
    const y = inside(top + height / 2, acrossY, HEIGHT);
    const isShown = (atX: number, atY: number) => {
      const [dx, dy] = [atX * WIDTH - x, atY * HEIGHT - y];
      return Math.abs(dx * cos - dy * sin) <= w / 2 && Math.abs(dx * sin + dy * cos) <= h / 2;
    };
    const isKept = heads.every(({ across, down }) =>
      across.every((atX) => down.every((atY) => isShown(atX, atY))),
    );
    if (isKept || !quarters) return { x, y, width: w, height: h, turn };
  }
}

/** The originals count from 1, and the finished pictures from here. */
const FIRST_FINISHED = 100;
const nameOf = (id: number) => `IMG_${id}.jpg`;

type Job = { isOver: boolean; readonly takes: boolean };

/** They as the phone sees them, and the phone. `note` hears of everything that happens there. */
export function photoScene({ evidence, note }: { evidence: string; note: (what: string) => void }) {
  const places = { ...START };
  let zoom = 1;
  let movedAt = Date.now();
  let frame: Promise<LiveFrame> | undefined;
  let taken: Buffer<ArrayBuffer>[] = [];
  let photographed: PhotoFraming["faces"] = [];
  let finished = FIRST_FINISHED;
  /** What the phone is at. A newer request or a stop ends it. */
  let current: Job = { isOver: true, takes: false };
  const framing = () => framingOf([places.owner, places.friend], zoom);
  const seen = () => ({ owner: zoomed(places.owner, zoom), friend: zoomed(places.friend, zoom) });
  const isTaking = () => current.takes && !current.isOver;
  const draw = async () => {
    const { owner, friend } = seen();
    return {
      jpeg: await jpeg(drawing([{ place: owner }, { place: friend, isFriend: true }], zoom)),
      width: WIDTH,
      height: HEIGHT,
    };
  };

  const camera = ({ url, credential }: { url: string; credential: string }) => {
    const addedAt = new Date().toISOString();
    const file = (id: number, name: string, bytes: number, width = WIDTH, height = HEIGHT) => ({
      id,
      name,
      folder: id > FIRST_FINISHED ? "DCIM/Camera" : "Pictures/Overseer",
      type: "image/jpeg",
      bytes,
      addedAt,
      takenAt: addedAt,
      width,
      height,
    });
    const send = async (upload: string, name: string, bytes: Uint8Array<ArrayBuffer>) => {
      await Bun.write(join(evidence, `${name}-${finished}.jpg`), bytes);
      const { ok, status } = await fetch(new URL(`/v1/phone-photos/${upload}/${name}`, url), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        body: bytes,
      });
      // As on a phone, the picture itself is safe, and she is told what is missing.
      if (!ok) note(`the small copy of ${name} did not arrive: HTTP ${status}`);
    };

    const act: NonNullable<LabCaller["camera"]>["act"] = async (action, report) => {
      note(JSON.stringify(action));
      if (action.kind === "finish_photo") {
        const id = Number(action.file.split("/")[1]);
        const { x, y, width, height, turn } = cutOf(
          action.crop,
          action.straighten ?? -LEAN,
          photographed,
        );
        const bytes = await jpeg(
          `<g transform="translate(${width / 2} ${height / 2}) rotate(${turn}) translate(${-x} ${-y})"><image href="data:image/jpeg;base64,${taken[id - 1]!.toString("base64")}" width="${WIDTH}" height="${HEIGHT}"/></g>`,
          width,
          height,
        );
        finished++;
        await send(action.upload, "photo", bytes);
        const about = file(finished, nameOf(finished), bytes.length, width, height);
        return { status: "photo", file: about, straightenedDegrees: turn };
      }

      const wasTaking = isTaking();
      current.isOver = true;
      if (action.kind === "stop_photo")
        return { status: wasTaking ? "stopped" : "nothing_to_stop" };
      const mine: Job = { isOver: false, takes: action.kind === "take_photo" };
      current = mine;
      if (action.zoom && action.zoom !== zoom) {
        zoom = action.zoom;
        frame = undefined;
      }
      const tell = () => report({ type: "camera.framing", measured: framing() });
      if (action.kind === "use_camera") {
        if (action.camera === "off") return { status: "camera", on: false };
        if (!action.setUp) return { status: "camera", on: true };
        void (async () => {
          for (; !mine.isOver; await Bun.sleep(1_000)) tell();
        })();
        return { status: "camera", on: true, framing: framing() };
      }

      const { people = 0, countdownSeconds, settleSeconds, waitSeconds } = action;
      const giveUpAt = Date.now() + waitSeconds * 1_000;
      const isReady = () =>
        !people || (whole(framing()) >= people && Date.now() - movedAt >= settleSeconds * 1_000);
      do {
        tell();
        if (people && Date.now() > giveUpAt) {
          mine.isOver = true;
          return { status: "not_ready", framing: framing() };
        }
        await Bun.sleep(1_000);
        if (mine.isOver) return { status: "stopped" };
      } while (!isReady());
      report({ type: "camera.countdown", measured: { seconds: countdownSeconds } });
      await Bun.sleep(countdownSeconds * 1_000);
      if (mine.isOver) return { status: "stopped" };
      const { faces } = framing();
      const { pictures, faces: sheet } = await burst(seen(), zoom);
      taken = pictures;
      photographed = faces;
      report({ type: "camera.taken", measured: { upload: action.upload, shots: SHOTS.length } });
      note("taken");
      for (const [index, bytes] of pictures.entries())
        await send(action.upload, `${index + 1}`, bytes);
      await send(action.upload, "faces", sheet);
      mine.isOver = true;
      return {
        status: "photos",
        best: PHONES_PICK,
        shots: SHOTS.map(({ eyes, sharpness }, index) => ({
          file: file(index + 1, nameOf(index + 1), pictures[index]!.length),
          straightenDegrees: -LEAN,
          faces: faces.map((face, who) =>
            Object.assign({ eyesOpen: eyes[who]!, smile: 0.3, sharpness }, face),
          ),
        })),
      } satisfies PhotoAnswer;
    };
    return { act, live: () => (frame ??= draw()) } satisfies LabCaller["camera"];
  };

  return {
    camera,
    framing,
    /** Whether the phone is still waiting for them, counting or taking pictures. */
    isTaking,
    /** The name of the newest finished picture. */
    finished: () => (finished > FIRST_FINISHED ? nameOf(finished) : undefined),
    /** How far they stand apart, which they know without a screen. */
    apartCm: () => Math.round(places.friend.left - places.owner.left),
    move(moves: Moves) {
      for (const who of ["owner", "friend"] as const) {
        const { leftCm, closerCm } = moves[who];
        if (!leftCm && !closerCm) continue;
        places[who] = moved(places[who], moves[who]);
        movedAt = Date.now();
        frame = undefined;
        note(`the ${who} moves ${leftCm} cm to their left and ${closerCm} cm closer`);
      }
    },
    /** Writes the burst as it would be taken if the owner stood right. */
    async draw() {
      const { pictures, faces } = await burst({
        ...START,
        owner: moved(START.owner, { leftCm: 32, closerCm: 0 }),
      });
      for (const [index, bytes] of pictures.entries())
        await Bun.write(join(evidence, `${index + 1}.jpg`), bytes);
      await Bun.write(join(evidence, "faces.jpg"), faces);
    },
  };
}
