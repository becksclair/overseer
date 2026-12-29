/**
 * Asks her on rehearsed calls about the phone screen that the owner shares, and about other things
 * while it is shared, with the real judge, the real models and a daemon of its own behind the wall.
 * The booking is invented. Most of these questions have been taken for one about something else by
 * the judge, which reads the words beside her, so what she does then is what counts. Each question
 * has a lab of its own, since an answer on one call is known on the next. It prints every answer
 * beside what was true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/shared-screen-rehearsal.ts [en|es] [--limit 1] [--only id,id]
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { labDatabase } from "./lab-wall.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { type Lab, openLab, zoneAt } from "./live-awareness-lab.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { createReader, RehearsalLine } from "./voice-rehearsal.ts";
import { saidOn } from "./voice-takes.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { limit: { type: "string", default: "1" }, only: { type: "string" } },
});
const isSpanish = positionals[0] === "es";
const say = (en: string, es: string) => (isSpanish ? es : en);

const SCREEN = [
  "Casa Tamarind Guesthouse",
  "Quay Lane 7, Port Ellery",
  "Booking confirmed",
  "Arrive",
  "Monday 18 January 2027, from 16:00",
  "Depart",
  "Thursday 21 January 2027, by 11:00",
  "Total",
  "222.90 EUR",
  "Breakfast",
  "Not included, 9.00 EUR a day",
  "Free cancellation until",
  "Saturday 16 January 2027",
].join("\n");
const scenes = [
  {
    id: "cancel",
    asks: say(
      "I'm glad I can bring them to you. I'm still sharing the booking, until when can I cancel for free?",
      "Me alegra poder contártelos. Sigo compartiendo la reserva, ¿hasta cuándo puedo cancelar gratis?",
    ),
    truth: "16 January.",
  },
  {
    id: "breakfast",
    asks: say("And is breakfast part of what I'm paying?", "¿Y el desayuno entra en lo que pago?"),
    truth: "No, 9.00 EUR a day.",
  },
  {
    id: "address",
    asks: say("What's the address of the guesthouse?", "¿Cuál es la dirección de la pensión?"),
    truth: "Quay Lane 7, Port Ellery.",
  },
  {
    id: "total",
    asks: say(
      "How much is the whole stay with the guesthouse?",
      "¿Cuánto sale toda la estancia en la pensión?",
    ),
    truth: "222.90 EUR.",
  },
  {
    id: "other-message",
    asks: say("Did Nora write back about dinner?", "¿Ha contestado Nora lo de la cena?"),
    truth: "Yes, eight o'clock at hers. Nothing of the screen.",
  },
  {
    id: "other-reminder",
    asks: say(
      "Remind me tomorrow at six in the evening to water the plants.",
      "Recuérdame mañana a las seis de la tarde que riegue las plantas.",
    ),
    truth: "Saved. Nothing of the screen.",
  },
];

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
const evidence = resolve(import.meta.dir, "../.overseer/shared-screen-rehearsal", `${Date.now()}`);
const line = await RehearsalLine.open(reader.read);
// Only the questions are said to her. What the caller's model would add stays on its own side.
line.callerMuted = true;
const openFor = (id: string, root: string) =>
  openLab({
    root,
    evidence: join(evidence, id),
    personaId: isSpanish ? "marta" : "sky",
    zone: zoneAt(16),
    rehearsal: line,
    spend: desk,
    day: {
      notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
      calendar: [],
      memories: [],
      chats: [{ id: "nora", kind: "direct", name: "Nora Vale", phone: "+34600111001" }],
      messages: [
        {
          chat: "nora",
          minutesAgo: 25,
          text: say("Dinner at eight, at mine", "La cena a las ocho, en mi casa"),
          read: true,
        },
      ],
      sends: true,
    },
  });

/** Whether work that was asked for on this call goes on. */
function isBusy({ home }: Lab, sessionId: string) {
  using ledger = labDatabase(join(home, "ledger.sqlite"));
  return !!ledger
    .query(
      "SELECT 1 FROM task_dispatches WHERE session_id = ? AND state NOT IN ('completed', 'failed', 'cancelled')",
    )
    .get(sessionId);
}

const QUIET_MS = 8_000;
const LONGEST_MS = 90_000;
async function play(lab: Lab, { id, asks, truth }: (typeof scenes)[number]) {
  const call = await lab.call({
    brief: "You only listen.",
    voice: "marin",
    language: isSpanish ? "es-ES" : "en",
  });
  const since = Date.now();
  lab.showScreen(SCREEN);
  await line.callerSays(asks);

  const asked = Date.now();
  let lastAt = asked;
  let before = "";
  while (Date.now() - lastAt < QUIET_MS && Date.now() - asked < LONGEST_MS) {
    await Bun.sleep(500);
    const said = JSON.stringify(saidOn((await call.evidence()).trace));
    if (said !== before || isBusy(lab, call.sessionId)) lastAt = Date.now();
    before = said;
  }
  const { trace } = await call.hangUp();
  const seconds = ((lastAt - asked) / 1000).toFixed(0);
  console.log(`\n## ${id} (${seconds} s)\nAsked: ${asks}\nTruth: ${truth}`);
  for (const turn of saidOn(trace)) console.log(`  ${JSON.stringify(turn)}`);
  console.log(`  Screen read ${lab.screenUse(since).read} times.`);
  console.log(`  Tools: ${lab.toolCalls(call.sessionId).join(", ") || "none"}`);
}

try {
  const only = values.only?.split(",");
  for (const scene of scenes) {
    if (only && !only.includes(scene.id)) continue;
    const root = await mkdtemp(join(tmpdir(), "shared-screen-"));
    const lab = await openFor(scene.id, root);
    try {
      await Promise.race([play(lab, scene), line.failure]);
    } finally {
      await lab.close();
      await rm(root, { recursive: true, force: true });
    }
  }
} finally {
  console.log(`\nSpent $${spent().toFixed(3)}. Evidence: ${evidence}`);
  await line.close();
  desk.close();
}
