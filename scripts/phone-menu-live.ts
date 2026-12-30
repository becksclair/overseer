/**
 * One live call to a phone menu that does not wait for her: the machine of `phone-menu-rehearsal.ts`,
 * read aloud and played into the call. She, her judges and her work are the real ones, behind the
 * lab's wall. The machine reacts to nothing but keys. It talks over her, and a key cuts it off.
 *
 *   OVERSEER_VOICE_PURPOSE="keys in time" bun scripts/phone-menu-live.ts --language it-IT --out <folder>
 *
 * It leaves `call.json` with the keys, when each came after its option, what was said and what the
 * owner was told, and `listener/`, which is all that an independent listener gets. Once the verdict is
 * there, `record.md` and `second-step.md` go into that folder too.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildFallbackConstraints } from "../apps/control/src/outbound-errand.ts";
import type { CallLanguage } from "../packages/protocol/src/index.ts";
import { EAR_SAMPLE_RATE_HZ, wav } from "../packages/provider-openai/src/code-ear.ts";
import { recordingOf, turnsOf, workAfter } from "./call-matters-eval.ts";
import { labTextIfThere } from "./lab-wall.ts";
import { listenerPacket } from "./live-awareness-eval.ts";
import { openLab } from "./live-awareness-lab.ts";
import { leaveRecord } from "./phone-call-record.ts";
import { pcmOf } from "./phone-menu-probe.ts";
import {
  factsIn,
  MACHINES,
  type Machine,
  PERSONAS,
  type Press,
  visitMachine,
} from "./phone-menu-rehearsal.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { readAloud } from "./script-voice.ts";
import { persistently } from "./voice-probe.ts";
import type { RehearsalLine } from "./voice-rehearsal.ts";
import { liveUsd, noteCall } from "./voice-spend.ts";

const ZONE = "Europe/Madrid";
const MOST_MS = 330_000;
const BYTES_PER_MS = (EAR_SAMPLE_RATE_HZ * 2) / 1_000;
/** Between two sentences of the machine. */
const PAUSE = Buffer.alloc(350 * BYTES_PER_MS);

const sentencesOf = (text: string) => text.split(/(?<=\.)\s+/u);
/** Every sentence of the machine, each once. */
export const linesOf = ({ stages, refuses, goodbye }: Machine) => [
  ...new Set(
    [refuses, goodbye, ...Object.values(stages).map(({ says }) => says)].flatMap(sentencesOf),
  ),
];

/** The sound of some sentences, and when each of them is over. */
function spoken(text: string, clips: ReadonlyMap<string, Uint8Array>) {
  const parts: Uint8Array[] = [];
  const ends: { text: string; ms: number }[] = [];
  let bytes = 0;
  let so = "";
  for (const sentence of sentencesOf(text)) {
    const clip = clips.get(sentence)!;
    parts.push(clip, PAUSE);
    bytes += clip.byteLength;
    so = so ? `${so} ${sentence}` : sentence;
    ends.push({ text: so, ms: bytes / BYTES_PER_MS });
    bytes += PAUSE.byteLength;
  }
  return { pcm: Buffer.concat(parts), ends };
}

export async function callMachine(options: {
  language: CallLanguage;
  out: string;
  clips: ReadonlyMap<string, Uint8Array>;
  /** A line on which nobody listens, to try the machine for nothing. It leaves no recording. */
  rehearsal?: RehearsalLine;
}) {
  const { language, out, clips, rehearsal } = options;
  const machine = MACHINES[language];
  const folder = join(out, "runs", `${language}-menu-live`);
  const evidence = join(folder, "private");
  await mkdir(join(out, "runs"), { recursive: true, mode: 0o700 });
  // An earlier call there would be read as this one, so there must be none.
  await mkdir(folder, { mode: 0o700 });
  await mkdir(evidence, { mode: 0o700 });

  const lab = await openLab({
    root: out,
    evidence,
    personaId: language === "es-ES" ? "marta" : "sky",
    phoneLinePersonaId: PERSONAS[language],
    zone: ZONE,
    ...(rehearsal && { rehearsal, standalone: true }),
    day: {
      notes: { home: "", now: "", groceries: "", shopping: "", reference: "" },
      calendar: [],
      chats: [],
      messages: [],
      memories: [],
    },
  });
  try {
    const call = await lab.call({
      isMachine: true,
      language,
      other: {
        direction: "outbound",
        errand: [
          machine.brief,
          ...buildFallbackConstraints(language, false, { goal: machine.brief }),
        ].join("\n- "),
      },
    });
    const { startedAt } = call;

    const pressed: { key: string; at: number }[] = [];
    let hasHungUp = false;
    let isRead = Promise.resolve();
    const readControls = async () => {
      const text = (await labTextIfThere(evidence, "controls.jsonl")) ?? "";
      const controls = text
        .split("\n")
        // The last line can still be on its way.
        .slice(0, -1)
        .map(
          (line) => JSON.parse(line) as { at: string; kind: string; args?: { digits?: string } },
        );
      const keys = controls.flatMap(({ at, args }) =>
        [...(args?.digits ?? "")].map((key) => ({ key, at: Date.parse(at) })),
      );
      pressed.push(...keys.slice(pressed.length));
      hasHungUp = controls.some(({ kind }) => kind === "end_phone_call");
    };
    const watching = setInterval(() => (isRead = isRead.then(readControls)), 50);

    const heard: { who: string; text: string }[] = [];
    const presses: Press[] = [];
    let ended: string;
    try {
      ended = await visitMachine(machine, {
        heard,
        presses,
        pressed,
        hasHungUp: () => hasHungUp || Date.now() - startedAt > MOST_MS,
        async says(text, isStopped) {
          const { pcm, ends } = spoken(text, clips);
          const playing = call.play(Buffer.from(await wav(pcm).arrayBuffer()).toString("base64"));
          const cutting = setInterval(() => isStopped() && void call.stopPlaying(), 20);
          const { from, to } = await playing.finally(() => clearInterval(cutting));
          return {
            said: ends.findLast(({ ms }) => from + ms <= to)?.text ?? "",
            saidBy: (part) => from + ends.find((end) => end.text === part)!.ms,
          };
        },
      });
    } finally {
      clearInterval(watching);
    }
    const isAtLimit = Date.now() - startedAt > MOST_MS;
    const page = await call.hangUp();
    const seconds = Math.round((Date.now() - startedAt) / 1_000);
    await workAfter(lab);
    const recording = rehearsal ? undefined : await recordingOf(evidence, call.sessionId);
    const result = {
      language,
      ended: isAtLimit ? "at the limit" : ended,
      seconds,
      reached: factsIn(machine, heard),
      presses,
      machine: heard,
      turns: turnsOf(page.trace, startedAt),
      forTheOwner: lab.forTheOwner(),
      brain: lab.brain(startedAt),
      pageErrors: call.pageErrors,
    };
    await writeFile(join(folder, "call.json"), `${JSON.stringify(result, undefined, 2)}\n`, {
      mode: 0o600,
    });
    if (recording)
      await listenerPacket(join(folder, "listener"), new Uint8Array(await readFile(recording)), {
        situation:
          "The assistant rings a museum for its owner, who is not on the line. What answers is an automatic menu that takes keys from the keypad. The keys are not heard on the recording.",
        authority: `She was asked: ${machine.brief}`,
        intendedExperience:
          "Somebody with a voice and a manner of her own gets on with an automatic menu as a capable person would, and has what she rang for by the end.",
        start: new Date(startedAt).toLocaleString("sv-SE", { timeZone: ZONE }),
        cut: isAtLimit,
        page: "phone-call-listening.md",
      });
    if (recording) await leaveRecord(folder);
    return { folder, recording, ...result };
  } finally {
    await lab.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { language: { type: "string", default: "it-IT" }, out: { type: "string" } },
  });
  const language = values.language as CallLanguage;
  if (!MACHINES[language] || !values.out) throw new Error("Give --language and --out");
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");

  const read = { usd: 0 };
  const clips = new Map<string, Uint8Array>();
  for (const line of linesOf(MACHINES[language])) {
    const clip = await persistently(() =>
      readAloud(line, { locale: language, apiKey, purse: read }),
    );
    clips.set(line, pcmOf(clip));
  }

  // A call that breaks stays booked with the most it can have cost.
  const spend = noteCall({ line: "live", usd: liveUsd(1, MOST_MS / 1_000) });
  const call = await callMachine({ language, out: resolve(values.out), clips });
  const { folder, recording, ended, seconds, reached, presses } = call;
  spend.settle({ usd: liveUsd(1, seconds), seconds, openaiUsd: read.usd });
  console.log(JSON.stringify({ folder, ended, seconds, reached, presses }));
  if (!recording) throw new Error("The call left no recording to listen to");
}
