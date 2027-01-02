/**
 * Has the real chat model put what the owner types into one of two calendars, a private and a work one,
 * and shows where each event went at the first try and what it said. The owner names no calendar. What
 * can belong in either is only shown, as whoever reads it has to judge that. The calendar tools are the
 * daemon's own. The phone, the people and the plans are invented.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/which-calendar-eval.ts [--language en|es-ES|it-IT] [--model claude-sonnet-5-6]
 *   [--effort medium] [--limit 0.3]
 *   bun scripts/which-calendar-eval.ts --rehearse
 *
 * `--rehearse` asks no model. It saves each event as a right answer would, and costs nothing.
 * `--limit` is the most, in dollars, that may be noted for the purpose before no further case starts.
 */
import { parseArgs } from "node:util";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { brainChatPrompt } from "../apps/control/src/operator-drivers.ts";
import {
  PhoneAppointments,
  removeAppointment,
  saveAppointment,
} from "../apps/control/src/phone-appointments.ts";
import { PhoneReadings } from "../apps/control/src/phone-readings.ts";
import { ANTHROPIC_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { ASKED_IN_APP, type OperatorToolBinding } from "../packages/operator-contract/src/index.ts";
import type { VoiceLocale } from "../packages/protocol/src/index.ts";
import { openPaidRun } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** More than one case should cost, with its tool calls. */
const MOST_FOR_ONE = 0.04;
const HOME = "ana.ruiz@mail.example";
const WORK = "ana@northwind.example";

type Case = { language: VoiceLocale; wants: typeof HOME | typeof WORK | "either"; said: string };
const CASES: Case[] = [
  { language: "en", wants: HOME, said: "Put the museum with my sister in, 14 March at 11." },
  { language: "en", wants: WORK, said: "Add the budget review with finance, 16 March 10 to 11." },
  { language: "en", wants: "either", said: "Lunch with Marcos on 18 March at two, add it please." },
  { language: "es-ES", wants: HOME, said: "Apúntame el dentista el 17 de marzo a las cinco." },
  {
    language: "es-ES",
    wants: WORK,
    said: "Pon la reunión con el cliente de Northwind el 19 de marzo de 9 a 10.",
  },
  { language: "es-ES", wants: "either", said: "Apunta un café con Lucía el 20 de marzo a las 12." },
  {
    language: "it-IT",
    wants: HOME,
    said: "Segnami la recita di mia figlia, il 21 marzo alle 16.",
  },
  {
    language: "it-IT",
    wants: WORK,
    said: "Aggiungi il colloquio con la candidata, 23 marzo dalle 15 alle 16.",
  },
  { language: "it-IT", wants: "either", said: "Metti una cena con Paolo il 24 marzo alle 20." },
];

/** A phone with both calendars, which answers at once. */
function inventedPhone() {
  const ledger = new Ledger(":memory:");
  const deviceId = crypto.randomUUID();
  const { payload } = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Phone",
  });
  const { ticket } = JSON.parse(payload) as { ticket: string };
  ledger.enrollAndroidDevice({
    ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Phone",
  });
  new AndroidHandoffs(ledger.database).register(deviceId, "token");
  const calendars = [WORK, HOME].map((account) => ({
    name: account,
    account,
    isOn: true,
    isSynced: true,
    canWrite: true,
  }));
  const events = [
    { title: "Yoga", calendar: HOME, day: "2027-03-15" },
    { title: "Team meeting", calendar: WORK, day: "2027-03-15" },
  ].map(({ title, calendar: of, day }, row) => ({
    event: `${row + 1}@${Date.parse(`${day}T09:00:00Z`)}`,
    title,
    calendar: of,
    start: `${day}T09:00:00Z`,
    endExclusive: `${day}T10:00:00Z`,
    allDay: false as const,
  }));
  /** The calendar of each event, in the order in which they were saved. */
  const savedIn: string[] = [];
  let revision = 0;

  async function wake() {
    const reading = { observedAt: new Date().toISOString(), timeZone: "Europe/Madrid", calendars };
    const update = { ...reading, events: [] };
    readings.accept(
      deviceId,
      { kind: "calendar", revision: ++revision, canRefresh: true, reading: update },
      true,
    );
    for (const { id } of readings.asked(deviceId))
      readings.answer(deviceId, { id, reading: { ...reading, events } });
    for (const asked of appointments.open(deviceId)) {
      const { title = "", start = "", end = start, calendar: named = "" } = asked.appointment ?? {};
      savedIn.push(named);
      const now = { event: `9@${revision}`, title, start, end, calendar: named, reminders: [] };
      const outcome = { kind: "saved" as const, calendar: named, now };
      appointments.answer(deviceId, { id: asked.id, revision: asked.revision, outcome });
    }
  }
  const readings = new PhoneReadings(ledger.database, () => true, wake);
  const appointments = new PhoneAppointments(ledger.database, readings.calendarPhones, wake);
  return { ledger, readings, appointments, savedIn, wake };
}

function toolsOf({ readings, appointments }: ReturnType<typeof inventedPhone>) {
  const read = readings.bind(true);
  return {
    tools: [...read.tools, appointments.saveTool(), removeAppointment],
    async invoke(name, args, call) {
      if (name === saveAppointment.name)
        return appointments.save(saveAppointment.inputSchema.parse(args), call.signal);
      if (name === removeAppointment.name)
        return appointments.remove(removeAppointment.inputSchema.parse(args), call.signal);
      return read.invoke(name, args, call);
    },
  } satisfies OperatorToolBinding;
}

const { values } = parseArgs({
  options: {
    language: { type: "string" },
    model: { type: "string", default: "claude-sonnet-5-6" },
    effort: { type: "string", default: "medium" },
    limit: { type: "string", default: "0.3" },
    rehearse: { type: "boolean" },
  },
});
const cases = CASES.filter(({ language }) => !values.language || language === values.language);

/** Prints where it went, and tells whether that was right at the first try. */
function judged({ language, wants, said }: Case, savedIn: string[], reply: string) {
  const isRight = savedIn.length === 1 && savedIn[0]!.includes(wants);
  const verdict = wants === "either" ? "READ IT" : isRight ? "right" : "WRONG";
  console.log(
    `${verdict} ${language}: "${said}"\n  saved in ${savedIn.join(", then ") || "none"}\n  reply ${JSON.stringify(reply)}`,
  );
  return verdict !== "WRONG";
}

async function rehearse() {
  for (const [at, one] of cases.entries()) {
    const phone = inventedPhone();
    await phone.wake();
    const { tools, invoke } = toolsOf(phone);
    const save = (more: object) =>
      invoke(
        saveAppointment.name,
        { title: one.said, start: "2027-03-14T11:00:00+01:00", ...more },
        { toolCallId: `said-${at}` },
      );
    const refused = (await save({})) as { calendars?: string[] };
    const calendar = refused.calendars?.find((name) => name.includes(one.wants)) ?? "";
    if (!calendar && one.wants !== "either") throw new Error("It was not asked to choose");
    if (calendar) await save({ calendar });
    const offered = JSON.stringify(tools.map(({ inputSchema }) => inputSchema.toJSONSchema()));
    if (!offered.includes(HOME)) throw new Error("The tool does not show the calendars");
    if (!judged(one, phone.savedIn, "")) process.exitCode = 1;
    phone.ledger.close();
  }
}

async function askModel() {
  openPaidRun();
  const anthropicKeyFile = process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
  if (!anthropicKeyFile) throw new Error("OVERSEER_ANTHROPIC_CREDENTIALS names the key file");
  const meter = meterCalls({ limitUsd: Number(values.limit) });
  const problems: string[] = [];
  let right = 0;
  // One after the other, so that each finds the prompt in the cache that the one before has read.
  for (const [at, one] of cases.entries()) {
    const release = await meter.hold(MOST_FOR_ONE, MOST_FOR_ONE);
    if (!release) {
      problems.push(String(meter.refusal(MOST_FOR_ONE)));
      break;
    }
    const over = new AbortController();
    const manager = new BrainOperatorManager({
      systemPrompt: brainChatPrompt(one.language),
      anthropicKeyFile,
      onUsage: meter.observe,
      onDiagnostic: ({ type, error, status }) => {
        const isRefused = type === "model.response" && typeof status === "number" && status >= 400;
        if (!isRefused && type !== "model.request_failed" && type !== "model.failed") return;
        problems.push(isRefused ? `HTTP ${status}` : `${type}: ${String(error)}`);
        // The owner's own chat can be on the same account, so nothing is tried again.
        over.abort();
      },
    });
    const phone = inventedPhone();
    await phone.wake();
    const operator = await manager.create(
      `which-calendar-${at}`,
      1,
      {
        instanceId: ANTHROPIC_PROVIDER,
        model: values.model,
        options: [{ id: "reasoningEffort", value: values.effort }],
      },
      "approval-required",
      ASKED_IN_APP,
    );
    let reply = "";
    let end = "nothing";
    try {
      const events = await operator.events(over.signal);
      const sent = await operator.dispatch(
        { kind: "prompt", commandId: `said-${at}`, text: one.said },
        {
          tools: toolsOf(phone),
          background: () => ({
            text: "It is Wednesday, 3 March 2027, 10:00 in Europe/Madrid. The owner is Ana Ruiz. She works at Northwind.",
            sources: [],
          }),
        },
      );
      end = "reason" in sent ? `${sent.kind}: ${sent.reason}` : sent.kind;
      if (sent.kind === "accepted")
        for await (const event of events) {
          if (event.kind === "assistant-text") reply = event.text;
          if (!["completed", "failed", "cancelled"].includes(event.kind)) continue;
          end = event.kind;
          break;
        }
    } finally {
      over.abort();
      await manager.discard(operator);
      await manager.close();
    }
    if (end !== "completed") {
      meter.lost();
      problems.push(`"${one.said}" ended as ${end}`);
    }
    release();
    if (problems.length) break;
    if (judged(one, phone.savedIn, reply)) right++;
    phone.ledger.close();
  }
  console.log(`${right} of ${cases.length} right or to be read, $${meter.usd.toFixed(3)}`);
  if (problems.length) console.log(problems.join("\n"));
  if (right < cases.length) process.exitCode = 1;
}

await (values.rehearse ? rehearse() : askModel());
