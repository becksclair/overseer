/** A coding job asks something, and the owner answers it in the inbox of any of their devices. */
import { expect, test } from "bun:test";
import { isCodingQuestion } from "@overseer/protocol";
import { loadBundledPersonas } from "@overseer/personas";
import { type CodingAnswers, type CodingQuestion, T3McpError } from "@overseer/t3-operator";
import { until } from "@overseer/test-support";
import { enrollPhone } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { resetCommand } from "./runtime-fixture.ts";
import { recordedSources, recordSources } from "./source-labels.ts";
import { codingLane, startTypedWork } from "./typed-work-fixture.ts";

const CARDS = { conversationCards: 1 };
const FORMAT: CodingQuestion = {
  requestId: "format",
  questions: [
    {
      id: "format",
      header: "Format",
      question: "Which format should the export have?",
      options: [{ label: "CSV" }, { label: "JSON" }],
    },
  ],
};

/** The Mac had a job started, which asks this. The owner has a phone and a tablet as well. */
async function asked(openAiRealtime?: FakePhoneRealtime) {
  const t3 = {
    waiting: [] as CodingQuestion[],
    got: [] as CodingAnswers[],
    /** Whether answers get lost on their way, and T3 says nothing of them. */
    isLossy: false,
  };
  let lane!: ReturnType<typeof codingLane>;
  let runtime: { codingJobEnded(sessionId: string): void } | undefined;
  const open = (ledger: Ledger) =>
    (lane = codingLane(
      ledger,
      [],
      async () => ({
        status: "waiting",
        running: true,
        runId: "run",
        questions: [...t3.waiting],
      }),
      (sessionId) => runtime?.codingJobEnded(sessionId),
      undefined,
      {
        async answer(_thread, requestId, answers, authorized) {
          if (!t3.waiting.some((one) => one.requestId === requestId) || !authorized()) return false;
          if (t3.isLossy) throw new T3McpError("Reply lost", "ambiguous");
          t3.got.push(answers);
          t3.waiting = t3.waiting.filter((one) => one.requestId !== requestId);
          return true;
        },
      },
    ));
  const work = await startTypedWork((ledger) => ({
    codingWorkers: open(ledger),
    ...(openAiRealtime && { openAiRealtime }),
  }));
  ({ runtime } = work);
  enrollPhone(work.ledger, "phone");
  enrollPhone(work.ledger, "tablet", "b".repeat(43));
  const device = async (sessionId: string, deviceId?: string, cards: object = CARDS) => {
    const owner = await work.owner(sessionId, deviceId, cards);
    const screen = cardScreen(owner.socket, sessionId, deviceId ? "android" : "desktop");
    return {
      ...owner,
      ...screen,
      async waits() {
        await until(() => screen.inInbox().length > 0, "a question in the inbox");
        return screen.inInbox()[0]!;
      },
      nothingWaits: () => until(() => screen.inInbox().length === 0, "no question in the inbox"),
      answer: (card: ReturnType<typeof screen.inInbox>[number], label: string) =>
        screen.respond(
          card,
          "QuestionRespond",
          { questionId: card.cardId, answers: [[label]] },
          label,
        ),
    };
  };
  const mac = await device("mac");
  work.follow([["delegate_coding", { task: "Write the export" }]]);
  mac.socket.send(task("mac", mac.socket.epoch, "code", "Have the export written"));
  await until(() => work.state("code") === "completed");
  return {
    work,
    t3,
    mac,
    device,
    phone: (cards?: object) => device("pocket", "phone", cards),
    tablet: (cards?: object) => device("table", "tablet", cards),
    async asks(question = FORMAT) {
      t3.waiting = [question];
      await lane.start();
    },
    look: () => lane.start(),
    item: () => work.ledger.phoneErrands.listInboxItems().find(isCodingQuestion)!,
  };
}

test("shows on every device in the inbox alone, and one answer settles it on all", async () => {
  const { t3, mac, phone, tablet, asks, item } = await asked();
  const [pocket, table] = [await phone(), await tablet()];
  await asks();
  const card = await pocket.waits();
  expect(card).toMatchObject({
    sessionId: "mac",
    cardId: item().dedupeKey,
    kind: "question",
    card: { questions: [{ options: [{ label: "CSV" }, { label: "JSON" }] }] },
  });
  // Also on the device whose own part of the conversation had started the job.
  expect((await mac.waits()).cardId).toBe(card.cardId);
  await table.waits();
  for (const each of [mac, pocket, table]) expect(each.shown().open).toEqual([]);

  const answer = pocket.answer(card, "CSV");
  pocket.elsewhere(answer);
  expect(await pocket.reply(answer)).toMatchObject({
    type: "command",
    duplicate: false,
    outcome: { status: "succeeded" },
  });
  expect(t3.got).toEqual([{ format: "CSV" }]);
  for (const each of [mac, pocket, table]) await each.nothingWaits();
  expect(item()).toMatchObject({
    state: "read",
    summary: expect.stringMatching(/^Your answer: CSV\n\nWhich format/u),
  });

  // Another device still had it on its screen.
  const late = table.answer(card, "JSON");
  table.elsewhere(late);
  expect(await table.reply(late)).toMatchObject({
    type: "error",
    error: { code: "answer_not_taken", message: expect.stringContaining("yours was not sent") },
  });
  pocket.elsewhere(answer, true);
  expect(await pocket.reply(answer, 2)).toMatchObject({ type: "command", duplicate: true });
  expect(t3.got).toHaveLength(1);
});

test("can be answered on the device that had asked for the job", async () => {
  const { t3, mac, asks } = await asked();
  await asks();
  const answer = mac.answer(await mac.waits(), "JSON");
  mac.elsewhere(answer);
  expect(await mac.reply(answer)).toMatchObject({ type: "command" });
  expect(t3.got).toEqual([{ format: "JSON" }]);
  await mac.nothingWaits();
});

test("waits on a device that comes later, and after a restart", async () => {
  const { work, t3, device, phone, asks } = await asked();
  await asks();
  await (await phone()).waits();
  await work.restart();
  const pocket = await device("pocket", "phone");
  const answer = pocket.answer(await pocket.waits(), "CSV");
  pocket.elsewhere(answer);
  await pocket.reply(answer);
  expect(t3.got).toEqual([{ format: "CSV" }]);
});

test("stays the item that it was for an app that does not know this", async () => {
  const { t3, phone, asks, item } = await asked();
  const older = await phone({});
  await asks();
  await until(() => older.socket.messages.some(({ type }) => type === "phone_inbox.changed"));
  expect(older.received("conversation.cards")).toEqual([]);
  expect(item()).toMatchObject({
    state: "unread",
    job: { status: "needs_decision" },
    summary: "Which format should the export have?\n• CSV\n• JSON",
  });
  expect(t3.got).toEqual([]);
});

test("is nothing for a device that may not read it", async () => {
  const { work, t3, mac, phone, tablet, asks } = await asked();
  const [pocket, table] = [await phone(), await tablet()];
  await asks();
  const card = await pocket.waits();
  work.ledger.revokeAndroidDevice("phone");
  const answer = pocket.answer(card, "CSV");
  pocket.elsewhere(answer);
  expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
  // What the job works from is secret now, so only the device that asked for it has the question.
  const other = await table.waits();
  recordSources(work.ledger.database, "mac", "task-code", "kept-out");
  work.ledger.conversation.withhold("mac");
  await table.nothingWaits();
  const secret = table.answer(other, "JSON");
  table.elsewhere(secret);
  expect(await table.reply(secret)).toMatchObject({ type: "error" });
  expect((await mac.waits()).cardId).toBe(card.cardId);
  expect(t3.got).toEqual([]);
});

test("her thread learns once what the owner answered, on any of their devices", async () => {
  const { mac, phone, asks } = await asked();
  const pocket = await phone();
  await asks();
  const answer = pocket.answer(await pocket.waits(), "CSV");
  pocket.elsewhere(answer);
  await pocket.reply(answer);
  for (const on of [mac, pocket]) {
    const prompt = await reads(on, `next-${on.sessionId}`);
    expect(prompt).toContain("The owner answered in their inbox what coding job");
    expect(prompt).toContain("and the answer went to that job");
    expect(prompt).toContain("Which format should the export have?");
    expect(prompt).toContain("CSV");
    const told = (await reads(on, `again-${on.sessionId}`)).split(
      "The owner answered in their inbox what coding job",
    );
    // Only what the first prompt left in the thread.
    expect(told).toHaveLength(2);
  }
});

/**
 * What her thread on this device gets with their next words. She can be writing to them on her own at
 * the same time, also elsewhere, so only the request with these words is theirs.
 */
async function reads(on: Pick<Device, "say">, id: string) {
  const words = `How far is the export? (${id})`;
  const requests = await on.say(id, words, [], []);
  return requests.find(({ text }) => text.includes(words))!.text;
}
type Device = Awaited<ReturnType<Awaited<ReturnType<typeof asked>>["phone"]>>;

/** The owner has answered on the phone what the job of the Mac asked. */
async function answered(line?: FakePhoneRealtime) {
  const at = await asked(line);
  const pocket = await at.phone();
  await at.asks();
  const answer = pocket.answer(await pocket.waits(), "CSV");
  pocket.elsewhere(answer);
  expect(await pocket.reply(answer)).toMatchObject({ type: "command" });
  return { ...at, pocket };
}
const ANSWERED = "answered in their inbox";

test("only the device that had the job started learns an answer to work that is kept from the others", async () => {
  const { work, mac, pocket } = await answered();
  recordSources(work.ledger.database, "mac", "task-code", "kept-out");
  work.ledger.conversation.withhold("mac");
  expect(await reads(pocket, "on-phone")).not.toContain(ANSWERED);
  expect(await reads(mac, "on-mac")).toContain(ANSWERED);
});

test("what it draws on is not named on another device, and keeps the answer there if it is unknown", async () => {
  const { work, pocket, tablet } = await answered();
  recordSources(work.ledger.database, "mac", "task-code", [{ kind: "mail", ref: "private-box" }]);
  expect(await reads(pocket, "on-phone")).toContain(ANSWERED);
  const drawn = recordedSources(work.ledger.database, "pocket", "task-on-phone");
  expect(drawn).toContainEqual({ kind: "mail" });
  expect(JSON.stringify(drawn)).not.toContain("private-box");
  recordSources(work.ledger.database, "mac", "task-code", "unknown");
  expect(await reads(await tablet(), "on-tablet")).not.toContain(ANSWERED);
});

test("a Reset of the part that had the job started takes the answer from her everywhere", async () => {
  const briefs: string[] = [];
  const line = Object.assign(new FakePhoneRealtime(), {
    noteWatch: ({ brief }: { brief: string }) => briefs.push(brief) > 0,
  });
  const { work, mac, pocket } = await answered(line);
  mac.socket.send(resetCommand("mac", mac.socket.epoch));
  await until(() => work.ledger.operatorGeneration("mac")?.threadGeneration === 2);
  for (const on of [mac, pocket])
    expect(await reads(on, `after-${on.sessionId}`)).not.toContain(ANSWERED);
  await openCall(work.runtime, "pocket", pocket.socket.epoch);
  expect(briefs.filter((brief) => brief.includes(ANSWERED))).toEqual([]);
});

test("a call that is on, and the next one, learn it without a word", async () => {
  const briefs: { key: string; brief: string; toSay?: unknown }[] = [];
  const line = Object.assign(new FakePhoneRealtime(), {
    noteWatch: (note: (typeof briefs)[number]) => briefs.push(note) > 0,
  });
  const { work, mac, phone, asks } = await asked(line);
  const pocket = await phone();
  await openCall(work.runtime, "pocket", pocket.socket.epoch);
  await asks();
  const answer = mac.answer(await mac.waits(), "CSV");
  mac.elsewhere(answer);
  await mac.reply(answer);
  const settled = () => briefs.filter(({ brief }) => brief.includes("answered in their inbox"));
  await until(() => settled().length > 0);
  expect(settled()).toHaveLength(1);
  const [note] = settled();
  expect(note!.toSay).toBeUndefined();
  expect(note!.brief).toContain("nothing left to answer there or to ask them about it");
  expect(note!.brief).toContain("CSV");

  await openCall(work.runtime, "mac", mac.socket.epoch);
  await until(() => settled().length === 2);
});

test("a call that was given the question learns that it was answered in T3 Code", async () => {
  const briefs: string[] = [];
  const nudges: string[] = [];
  const line = Object.assign(new FakePhoneRealtime(), {
    // Like the gateway, it takes only what already has words.
    enqueueIdleNudge({ content }: { content: string | (() => string) }) {
      const words = typeof content === "function" ? content() : content;
      return words !== "" && nudges.push(words) > 0;
    },
    noteWatch: ({ brief }: { brief: string }) => briefs.push(brief) > 0,
  });
  const { work, t3, phone, asks, look } = await asked(line);
  const pocket = await phone();
  await openCall(work.runtime, "pocket", pocket.socket.epoch);
  await asks();
  await until(() => nudges.some((words) => words.includes("Which format")), "the question");
  t3.waiting = [];
  await look();
  await until(() => briefs.some((brief) => brief.includes("no longer waits for an answer")));
  expect(briefs.at(-1)).toContain("nothing left to answer there or to ask them about it");
});

/** What can end a question whose answer T3 never confirmed. */
const ENDS = {
  gone: ({ t3 }: Asked) => void (t3.waiting = []),
  "handed off": ({ work }: Asked) =>
    void work.ledger.database.run("UPDATE coding_worker_jobs SET project_id = 'another'"),
};
type Asked = Awaited<ReturnType<typeof asked>>;

/** They answer on the phone, and T3 does not confirm that. */
async function unconfirmed(at: Asked, pocket: Device) {
  at.t3.isLossy = true;
  const answer = pocket.answer(await pocket.waits(), "CSV");
  pocket.elsewhere(answer);
  expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
  pocket.socket.errors.length = 0;
}

test.each([
  ["gone", ["gone"], "is over"],
  ["handed off", ["handed off"], "may wait"],
  ["gone, and its job was handed off later", ["gone", "handed off"], "is over"],
] as const)(
  "her thread learns of an answer that T3 did not confirm as the item has it, once the question is %s",
  async (_, ends, stands) => {
    const at = await asked();
    const pocket = await at.phone();
    await at.asks();
    await unconfirmed(at, pocket);
    for (const end of ends) {
      ENDS[end](at);
      await at.look();
    }
    expect(at.item().summary).toContain("T3 Code did not confirm that it arrived");
    expect(at.item().summary.includes("If the question still waits")).toBe(stands === "may wait");
    for (const on of [at.mac, pocket]) {
      const prompt = await reads(on, `next-${on.sessionId}`);
      expect(prompt).toContain("T3 Code did not confirm that it arrived");
      expect(prompt).toContain("CSV");
      expect(prompt).not.toContain("the answer went to that job");
      expect(prompt.includes("The question is over")).toBe(stands === "is over");
      expect(prompt.includes("If the question still waits")).toBe(stands === "may wait");
    }
  },
);

const SAID = {
  en: {
    given: "the answer went to that job",
    unconfirmed: "T3 Code did not confirm that it arrived",
    over: "no longer waits for an answer",
    mayWait: "If the question still waits, it can be answered in T3 Code",
  },
  "es-ES": {
    given: "la respuesta ha llegado a ese trabajo",
    unconfirmed: "T3 Code no ha confirmado que la respuesta llegara",
    over: "ya no espera respuesta",
    mayWait: "Si la pregunta sigue esperando, se puede responder en T3 Code",
  },
  "it-IT": {
    given: "la risposta è arrivata a quel lavoro",
    unconfirmed: "T3 Code non ha confermato che la risposta sia arrivata",
    over: "non aspetta più una risposta",
    mayWait: "Se la domanda aspetta ancora, si può rispondere in T3 Code",
  },
};
test.each(
  (["en", "es-ES", "it-IT"] as const).flatMap((locale) =>
    (["gone", "handed off"] as const).flatMap((end) =>
      [true, false].map((isAnswered) => ({ locale, end, isAnswered })),
    ),
  ),
)(
  "a call learns how a question stands that T3 confirmed no answer to: %o",
  async ({ locale, end, isAnswered }) => {
    const briefs: string[] = [];
    const nudges: string[] = [];
    const line = Object.assign(new FakePhoneRealtime(), {
      enqueueIdleNudge({ content }: { content: string | (() => string) }) {
        const words = typeof content === "function" ? content() : content;
        return words !== "" && nudges.push(words) > 0;
      },
      noteWatch: ({ brief }: { brief: string }) => briefs.push(brief) > 0,
    });
    const at = await asked(line);
    const pocket = await at.phone();
    if (locale !== "en")
      at.work.ledger.database.run(
        "UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = 'pocket'",
        [JSON.stringify(loadBundledPersonas().get(locale === "es-ES" ? "marta" : "renata"))],
      );
    await openCall(at.work.runtime, "pocket", pocket.socket.epoch);
    await at.asks();
    await until(() => nudges.some((words) => words.includes("Which format")), "the question");
    if (isAnswered) await unconfirmed(at, pocket);
    ENDS[end](at);
    await at.look();
    const said = SAID[locale];
    const settled = () =>
      briefs.filter((brief) => brief.includes(said.over) || brief.includes(said.mayWait));
    await until(() => settled().length > 0, "how the question stands");
    expect(settled()).toHaveLength(1);
    const [brief] = settled();
    expect({
      given: brief!.includes(said.given),
      unconfirmed: brief!.includes(said.unconfirmed),
      over: brief!.split("{")[0]!.includes(said.over),
      mayWait: brief!.includes(said.mayWait),
    }).toEqual({
      given: false,
      unconfirmed: isAnswered,
      over: end === "gone",
      mayWait: end === "handed off",
    });
  },
);
