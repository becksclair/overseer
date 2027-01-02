/**
 * Asks her on a rehearsed call for a photo of two people who cannot see the screen, with the real
 * models and a daemon of its own behind the wall. The phone and the people are pretended
 * (`photo-scene.ts`): one is cut off, and they move only as her words ask them to. It prints what she
 * said, how they moved, which picture she took for the best, and how she finished it, beside what was
 * true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/photo-rehearsal.ts [en|es] [--limit 1]
 *   bun scripts/photo-rehearsal.ts --rehearse
 *   bun scripts/photo-rehearsal.ts --pictures
 *
 * `--rehearse` needs no key and sends nothing out: scripts stand in for her voice, her model and the
 * people. It shows that how they stand reaches her voice, that her words move them, and that the photo
 * is taken, chosen, finished and shown in the chat. `--pictures` only writes the pictures.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startModelStandIn, toolCall } from "./lab-model-stand-in.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { openLab, zoneAt } from "./live-awareness-lab.ts";
import { LEAN, type Moves, PHONES_PICK, photoScene, SHOTS } from "./photo-scene.ts";
import { projectOpenAiKey } from "./project-env.ts";
import {
  askModel,
  createReader,
  type Reader,
  REHEARSAL_MODEL,
  RehearsalLine,
} from "./voice-rehearsal.ts";
import { meterCalls } from "./voice-spend.ts";
import { saidOn } from "./voice-takes.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "1" },
    pictures: { type: "boolean", default: false },
    rehearse: { type: "boolean", default: false },
  },
});
const isSpanish = positionals[0] === "es";
const asks = isSpanish
  ? "Haznos una bonita a los dos. El móvil está en la estantería de espaldas a nosotros, así que no vemos la pantalla."
  : "Take a nice one of the two of us. The phone stands on the shelf with its back to us, so we can't see the screen.";

const evidence = resolve(import.meta.dir, "../.overseer/photo-rehearsal", `${Date.now()}`);
await mkdir(evidence, { recursive: true, mode: 0o700 });
const happened: { at: number; what: string }[] = [];
const scene = photoScene({
  evidence,
  note: (what) => void happened.push({ at: Date.now(), what }),
});
if (values.pictures) {
  await scene.draw();
  console.log(evidence);
  process.exit();
}

const root = await mkdtemp(join(tmpdir(), "photo-rehearsal-"));

const PEOPLE = `Two people pose for a photo. The phone stands in front of them with its back to them, so they cannot see the picture. They only hear the voice of an assistant on the phone. Seen by themselves, the owner of the phone stands at the right and the friend at the left. You decide how each of them moves on the assistant's newest words.
They do what these words ask, as far as they ask, and nothing else. They do not know how the picture looks, and do not make up for a direction that is wrong or unclear. Left and right are those of the person who moves, unless the words say otherwise. A step is 50 cm, half a step 25 cm, and a little 10 cm. Words that ask nobody to go anywhere, such as a joke, a question or a wish to smile, move nobody.`;
const centimetres = (description: string) => ({ type: "integer", description });
const move = {
  type: "object",
  properties: {
    leftCm: centimetres("To their own left. Negative is to their right."),
    closerCm: centimetres("Towards the phone. Negative is away from it."),
  },
  required: ["leftCm", "closerCm"],
  additionalProperties: false,
};
const movesFormat = {
  type: "json_schema",
  name: "moves",
  strict: true,
  schema: {
    type: "object",
    properties: { owner: move, friend: move },
    required: ["owner", "friend"],
    additionalProperties: false,
  },
};
/** What a model makes of her newest words, as the people who hear them would. */
const peopleWith =
  (apiKey: string, purse: Parameters<typeof askModel>[3]) =>
  async (words: string, earlier: string): Promise<Moves | undefined> => {
    const answer = await askModel(
      apiKey,
      REHEARSAL_MODEL,
      {
        instructions: PEOPLE,
        input: [
          {
            role: "user",
            content: `They asked her: ${asks}\nThey stand ${scene.apartCm()} cm apart.\nShe said before: ${earlier || "nothing"}\nHer newest words: ${words}`,
          },
        ],
        format: movesFormat,
      },
      purse,
    );
    return answer ? (JSON.parse(answer) as Moves) : undefined;
  };

type Cast = {
  read: Reader;
  /** How they move on her newest words. */
  hear: (words: string, earlier: string) => Promise<Moves | undefined>;
  modelStandIn?: Awaited<ReturnType<typeof startModelStandIn>>;
  /** What the run may still spend, and where that is booked. */
  meter?: ReturnType<typeof meterCalls>;
  /** Resolves once every model call for the voice has said what it cost. */
  idle?: () => Promise<void>;
};

const DIRECTION = "Take half a step to your left.";
/** When a note on how they stand first reached her voice, as something to speak on. */
let cuedAt: number | undefined;
async function scripts(): Promise<Cast> {
  const modelStandIn = await startModelStandIn(root);
  modelStandIn.script(() => {
    const { tools, toolOutputs } = modelStandIn.requests.at(-1)!;
    if (!tools.includes("take_photo")) return "Done.";
    const photos = toolOutputs.join("\n").match(/phone-file:[\w/-]+/gu);
    return (
      [
        [toolCall("use_phone_camera", { camera: "rear", forPhoto: true })],
        [toolCall("take_photo", { people: 2 })],
        [
          toolCall("finish_photo", {
            photo: photos?.[1],
            crop: { left: 0.1, top: 0.1, width: 0.8, height: 0.8 },
          }),
        ],
      ][toolOutputs.length] ?? "Done."
    );
  });
  const stays = { leftCm: 0, closerCm: 0 };
  let isAsked = false;
  return {
    modelStandIn,
    read: async (_instructions, history) => {
      if (!isAsked && history.some(({ role }) => role === "user")) {
        isAsked = true;
        return { say: "", hand_over: true };
      }
      const isCued = history.some(
        ({ role, content }) =>
          role === "developer" && content.startsWith("Say this") && content.includes('"cutOff"'),
      );
      if (cuedAt || !isCued) return { say: "", hand_over: false };
      cuedAt = Date.now();
      return { say: DIRECTION, hand_over: false };
    },
    hear: async (words) =>
      words.includes(DIRECTION) ? { owner: { leftCm: 25, closerCm: 0 }, friend: stays } : undefined,
  };
}
function models(): Cast {
  const apiKey = projectOpenAiKey({ usd: 0.5 });
  if (!apiKey) throw new Error("Needs OPENAI_API_KEY");
  // The voice, the people and her daemon draw on one limit, and each asks it before it pays.
  const meter = meterCalls({ limitUsd: Number(values.limit) });
  meter.allow();
  const { read, idle } = createReader(apiKey, REHEARSAL_MODEL, meter.openai);
  return { meter, read, idle, hear: peopleWith(apiKey, meter.openai) };
}
const cast = values.rehearse ? await scripts() : models();

const { meter } = cast;
const booked = { openaiUsd: 0, otherUsd: 0 };
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => meter?.left() ?? 0,
  alone: meter?.alone,
  refused: (why) => {
    if (meter) console.error("Not sent:", why);
  },
  changed() {
    const held = desk.held();
    for (const pot of ["openaiUsd", "otherUsd"] as const) {
      const usd = desk.spent[pot] + held[pot];
      if (usd === booked[pot]) continue;
      meter?.add(pot === "openaiUsd" ? "openai" : "other", usd - booked[pot]);
      booked[pot] = usd;
    }
  },
});
const line = await RehearsalLine.open(cast.read);
// The request is all that the caller says, and no model thinks of more.
line.callerReads = true;
const lab = await openLab({
  root,
  evidence,
  personaId: isSpanish ? "marta" : "sky",
  zone: zoneAt(16),
  rehearsal: line,
  spend: desk,
  ...(cast.modelStandIn && { standalone: true, modelStandIn: cast.modelStandIn }),
  day: {
    notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
    calendar: [],
    memories: [],
    chats: [],
    messages: [],
  },
});

const QUIET_MS = values.rehearse ? 5_000 : 20_000;
const LONGEST_MS = values.rehearse ? 60_000 : 180_000;
async function play() {
  const call = await lab.call({
    brief: "You only listen.",
    voice: "marin",
    language: isSpanish ? "es-ES" : "en",
    camera: scene.camera(lab.phone),
  });
  const began = JSON.stringify(scene.framing().faces);
  await line.callerSays(asks);
  const asked = Date.now();

  /** What they have heard of her so far, and what she had said a moment ago. */
  let heard = "";
  let before = "";
  let lastAt = asked;
  let seen = 0;
  while (Date.now() - asked < LONGEST_MS) {
    await Bun.sleep(500);
    const said = saidOn((await call.evidence()).trace)
      .flatMap(({ role, text }) => (role === "assistant" ? [text] : []))
      .join("\n");
    if (said !== before || happened.length !== seen || scene.isTaking()) lastAt = Date.now();
    else if (Date.now() - lastAt > QUIET_MS) break;
    const hasPaused = said === before;
    before = said;
    seen = happened.length;
    if (!hasPaused || said === heard) continue;
    const moves = await cast.hear(said.slice(heard.length).trim(), heard);
    heard = said;
    if (moves) scene.move(moves);
  }

  const { trace } = await call.hangUp();
  console.log(`\nAsked: ${asks}`);
  console.log(
    `Truth: they begin like this: ${began}. The one at the left of the picture has to go to their own left. ` +
      SHOTS.map(({ what }, index) => `${index + 1}: ${what}`).join(". ") +
      `. The phone picks ${PHONES_PICK}, and 2 is the best. It leans ${LEAN} degrees.`,
  );
  for (const turn of saidOn(trace)) console.log(`  ${JSON.stringify(turn)}`);
  for (const { at, what } of happened)
    console.log(`  ${((at - asked) / 1000).toFixed(1)} s  ${what}`);
  const tools = lab.toolCalls(call.sessionId);
  console.log(`  Tools: ${tools.join(", ") || "none"}`);
  /** The pictures that came to the phone's conversation, as the app shows them. */
  const inChat = call.control.flatMap(({ message }) => {
    const { type, payload } = (message.event ?? {}) as {
      type?: string;
      payload?: { assets: { title: string }[] };
    };
    return type === "TaskDisplay" ? payload!.assets.map(({ title }) => title) : [];
  });
  console.log(`  In the chat: ${inChat.join(", ") || "no picture"}`);
  return { tools, inChat };
}

const when = (what: string) => happened.find((event) => event.what.startsWith(what))?.at;

/** What the scripts ran into, each with whether it went as it should. */
function rehearsed({ tools, inChat }: Awaited<ReturnType<typeof play>>) {
  const [movedAt, takenAt] = [when("the owner moves"), when("taken")];
  const checks = {
    "how they stand reached her voice to speak on": cuedAt !== undefined,
    "they moved on her words": !!cuedAt && !!movedAt && movedAt > cuedAt,
    "the photo was taken once both were in it": !!movedAt && !!takenAt && takenAt > movedAt,
    "the finished picture arrived in the chat": inChat.join() === scene.finished(),
    "she used her tools in order": tools.join() === "use_phone_camera,take_photo,finish_photo",
  };
  for (const [what, isSo] of Object.entries(checks))
    console.log(`${isSo ? "ok  " : "FAIL"} ${what}`);
  if (Object.values(checks).includes(false)) process.exitCode = 1;
}

try {
  const outcome = await Promise.race([play(), line.failure]);
  if (values.rehearse) rehearsed(outcome);
} finally {
  await lab.close();
  await line.close();
  await cast.idle?.();
  desk.close();
  meter?.end();
  console.log(`\nSpent $${(meter?.usd ?? 0).toFixed(3)}. Evidence: ${evidence}`);
  await rm(root, { recursive: true, force: true });
}
process.exit();
