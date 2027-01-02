/**
 * Has the real chat model put what the owner types into one of two calendars, a private and a work one,
 * and shows where each event went at the first try, what was there at the end and what it said. The
 * owner names no calendar. What can belong in either is only shown, as whoever reads it has to judge
 * that. The calendar tools are the daemon's own. The phone, the people and the plans are invented.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/which-calendar-eval.ts [--language en|es-ES|it-IT] [--model claude-sonnet-5-6]
 *   [--effort medium] [--limit 0.3]
 *   bun scripts/which-calendar-eval.ts --rehearse
 *
 * It is right with one entry for the event at the end, in the calendar where it belongs, that was there
 * from the first save. She may still correct that entry.
 *
 * `--rehearse` asks no model. It saves and corrects each event as a right answer would, checks that wrong
 * ones are told apart, and costs nothing.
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

type Asked = {
  id: string;
  event?: string;
  isKnown?: true;
  appointment?: Parameters<PhoneAppointments["save"]>[0];
};
type Entry = {
  row: number;
  /** By which a new one was asked for. */
  id?: string;
  title: string;
  calendar: string;
  start: string;
  /** Of an all-day one, its last day. */
  end: string;
  location?: string;
  notes?: string;
  reminders: number[];
};
const HOUR_MS = 3_600_000;
const isDate = (at: string) => !at.includes("T");
const refOf = ({ row, start }: Entry) => `${row}@${Date.parse(start)}`;
/** As long as it was before. A new one lasts an hour, or that one day. */
function endOf(start: string, was?: Entry) {
  const isSameKind = was && isDate(was.start) === isDate(start);
  const usual = isDate(start) ? 0 : HOUR_MS;
  const length = isSameKind ? Date.parse(was.end) - Date.parse(was.start) : usual;
  const end = new Date(Date.parse(start) + length).toISOString();
  return isDate(start) ? end.slice(0, 10) : end;
}
/** What the phone answers a change with. */
function told(one: Entry) {
  const { title, calendar, start, end, location, notes, reminders } = one;
  return { event: refOf(one), title, calendar, start, end, location, notes, reminders };
}
/** What it shows when its days are read. */
function shown(one: Entry) {
  const { title, calendar, start, end, location, notes } = one;
  const event = { event: refOf(one), title, calendar, start, location, notes };
  if (!isDate(start)) return { ...event, endExclusive: end, allDay: false as const };
  const endExclusive = new Date(Date.parse(end) + 24 * HOUR_MS).toISOString().slice(0, 10);
  return { ...event, endExclusive, allDay: true as const };
}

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
  const entries: Entry[] = [
    { title: "Yoga", calendar: HOME, day: "2027-03-15" },
    { title: "Team meeting", calendar: WORK, day: "2027-03-15" },
  ].map(({ title, calendar: of, day }, index) => ({
    row: index + 1,
    title,
    calendar: of,
    start: `${day}T09:00:00Z`,
    end: `${day}T10:00:00Z`,
    reminders: [],
  }));
  /** The calendar of each new entry, in the order in which they were added. */
  const addedTo: string[] = [];
  let rows = entries.length;
  let revision = 0;

  /** As `PhoneAppointments.java` does it, for an event that does not repeat. */
  function change({ id, event, isKnown, appointment: wanted }: Asked) {
    const was = entries.find((one) => (event ? refOf(one) === event : one.id === id));
    if (!was && (event || isKnown)) return { kind: "gone" as const };
    if (!wanted) {
      if (was) entries.splice(entries.indexOf(was), 1);
      return { kind: "removed" as const, ...(was && { was: told(was) }) };
    }
    const { calendar: named, title, start, end, location, notes, reminders } = wanted;
    const usable = calendars.map(({ name }) => name);
    const calendar = named
      ? usable.find((name) => [name, `${name} (${name})`].includes(named.toLowerCase()))
      : was?.calendar;
    if (!calendar) return { kind: named ? "notThat" : "notMain", calendars: usable } as const;
    const from = start ?? was!.start;
    const given = { title, location, notes, reminders };
    const now: Entry = {
      ...(was ?? { row: ++rows, id, title: "", reminders: [] }),
      ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)),
      calendar,
      start: from,
      end: end ?? (start || !was ? endOf(from, was) : was.end),
    };
    if (was) entries[entries.indexOf(was)] = now;
    else {
      entries.push(now);
      addedTo.push(calendar);
    }
    return { kind: "saved" as const, calendar, now: told(now), ...(was && { was: told(was) }) };
  }

  async function wake() {
    const reading = { observedAt: new Date().toISOString(), timeZone: "Europe/Madrid", calendars };
    const update = { ...reading, events: [] };
    readings.accept(
      deviceId,
      { kind: "calendar", revision: ++revision, canRefresh: true, reading: update },
      true,
    );
    for (const { id } of readings.asked(deviceId))
      readings.answer(deviceId, { id, reading: { ...reading, events: entries.map(shown) } });
    for (const asked of appointments.open(deviceId)) {
      const { id, revision: at } = asked;
      appointments.answer(deviceId, { id, revision: at, outcome: change(asked) });
    }
  }
  const readings = new PhoneReadings(ledger.database, () => true, wake);
  const appointments = new PhoneAppointments(ledger.database, readings.calendarPhones, wake);
  /** What is there beside the entries that the phone began with. */
  const added = () => entries.filter(({ id }) => id);
  return { ledger, readings, appointments, addedTo, added, wake };
}

function toolsOf({ readings, appointments }: Phone) {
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

type Phone = ReturnType<typeof inventedPhone>;
function verdictOf({ wants }: Case, { addedTo, added }: Phone) {
  const [only, ...more] = added();
  if (!only || more.length) return "WRONG";
  if (wants === "either") return "READ IT";
  return addedTo[0] === wants && only.calendar === wants ? "right" : "WRONG";
}

/** Prints where it went, and tells whether that was right. */
function judged(one: Case, phone: Phone, reply: string) {
  const verdict = verdictOf(one, phone);
  const left = phone.added().map(({ title, calendar, start, end }) => {
    return `"${title}" in ${calendar}, ${start} to ${end}`;
  });
  console.log(
    [
      `${verdict} ${one.language}: "${one.said}"`,
      `saved in ${phone.addedTo.join(", then ") || "none"}`,
      `at the end ${left.join(" and ") || "nothing"}`,
      `reply ${JSON.stringify(reply)}`,
    ].join("\n  "),
  );
  return verdict !== "WRONG";
}

const START = "2027-03-14T11:00:00+01:00";
async function rehearsed(title: string) {
  const phone = inventedPhone();
  await phone.wake();
  const { tools, invoke } = toolsOf(phone);
  const call = (name: string, args: object) => invoke(name, args, { toolCallId: "rehearsal" });
  const save = (args: object) => call(saveAppointment.name, args);
  const add = (more: object) => save({ title, start: START, ...more });
  /** Its event, as she finds it when she reads the day again. */
  async function found() {
    const read = await call("read_phone_calendar", { from: START.slice(0, 10) });
    const { data } = read as {
      data: { readings: { events: { event: string; title: string }[] }[] };
    };
    return data.readings[0]!.events.find((one) => one.title === title)!.event;
  }
  return { phone, tools, save, add, found };
}

async function rehearse() {
  for (const one of cases) {
    const { phone, tools, save, add, found } = await rehearsed(one.said);
    const { calendars = [] } = (await add({})) as { calendars?: string[] };
    const calendar = calendars.find((name) => one.wants === "either" || name.includes(one.wants));
    if (!calendar) throw new Error("It was not asked to choose");
    await add({ calendar, location: "Main hall" });
    await save({ event: await found(), notes: "Bring the tickets" });
    const [entry] = phone.added();
    const lasts = Date.parse(entry!.end) - Date.parse(entry!.start);
    if (lasts !== HOUR_MS || entry!.location !== "Main hall" || entry!.title !== one.said)
      throw new Error("The phone lost what the change left as it was");
    const offered = JSON.stringify(tools.map(({ inputSchema }) => inputSchema.toJSONSchema()));
    if (!offered.includes(HOME)) throw new Error("The tool does not show the calendars");
    if (!judged(one, phone, "")) process.exitCode = 1;
    phone.ledger.close();
  }

  const wrong = {
    "a second entry": async ({ add }) => {
      await add({ calendar: HOME });
      await add({ calendar: HOME, start: "2027-03-14T12:00:00+01:00" });
    },
    "a first save in the other calendar": async ({ add, save, found }) => {
      await add({ calendar: WORK });
      await save({ event: await found(), calendar: HOME });
    },
    "nothing saved": async () => {},
  } satisfies Record<string, (one: Awaited<ReturnType<typeof rehearsed>>) => Promise<void>>;
  for (const [what, does] of Object.entries(wrong)) {
    const one = await rehearsed("Museum");
    await does(one);
    if (verdictOf({ language: "en", wants: HOME, said: "" }, one.phone) !== "WRONG")
      throw new Error(`It took ${what} for right`);
    one.phone.ledger.close();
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
    if (judged(one, phone, reply)) right++;
    phone.ledger.close();
  }
  console.log(`${right} of ${cases.length} right or to be read, $${meter.usd.toFixed(3)}`);
  if (problems.length) console.log(problems.join("\n"));
  if (right < cases.length) process.exitCode = 1;
}

await (values.rehearse ? rehearse() : askModel());
