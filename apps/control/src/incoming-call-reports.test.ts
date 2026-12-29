import { expect, test } from "bun:test";
import { loadBundledPersonas } from "@overseer/personas";
import type { PhoneInboxItem } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { connect, enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { createIncomingCallReader, type IncomingCallReader } from "./call-summary.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const NUMBER = "+390550000001";
const SAID = [
  "caller: Buongiorno, sono Tullio della Bottega dei Limoni.",
  "assistant: Buongiorno, mi dica.",
  "caller: La lampada è pronta, sono quaranta euro. Chiudiamo alle sei.",
];
const REPORT =
  "Tullio of Bottega dei Limoni says the lamp is ready. It costs €40, and they close at 6.";
const readsAs =
  (report: string, isSpam = false): IncomingCallReader =>
  async () => ({ report, isSpam });

/** The owner has a conversation, and other people ring the phone line. */
async function phoneLine(
  readIncomingCall?: IncomingCallReader,
  { persona, ...options }: Partial<OperatorRuntimeOptions> & { persona?: string } = {},
) {
  const voice = new FakePhoneRealtime();
  const work = await startTypedWork({
    openAiRealtime: voice,
    ...(readIncomingCall && { readIncomingCall }),
    ...options,
  });
  enrollPhone(work.ledger, "phone");
  const mac = await work.owner("mac");
  await mac.say("before", "Good morning", [], []);
  if (persona)
    work.ledger.database.run(
      "UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = 'mac'",
      [JSON.stringify(loadBundledPersonas().get(persona))],
    );
  const items = (): PhoneInboxItem[] => work.ledger.phoneErrands.listInboxItems();
  return Object.assign(work, {
    mac,
    items,
    async ring({
      id = "phone-line-1",
      number = NUMBER,
      callDirection = "inbound",
    }: { id?: string; number?: string | null; callDirection?: "inbound" | "outbound" } = {}) {
      const line = await connect(work.runtime.port!, id, {
        type: "start",
        owner: "desktop",
        sessionChannel: "phone_call",
        callerNumber: number,
        callDirection,
      });
      onCleanup(() => line.close());
      await openCall(work.runtime, id, line.epoch, { sessionChannel: "phone_call" });
      let startMs = 0;
      return {
        async say(...turns: string[]) {
          for (const turn of turns) {
            const [role, text] = turn.split(": ", 2) as [string, string];
            await work.runtime.recordPhoneTurn({
              voiceSessionId: id,
              providerSessionId: `rtc_${id}`,
              role: role === "caller" ? "user" : "assistant",
              text,
              startMs: (startMs += 1_000),
            });
          }
        },
        async hangUp() {
          const ended = { sessionId: id, connectionEpoch: line.epoch };
          expect((await openAiCall(work.runtime, "DELETE", ended)).ok).toBe(true);
        },
      };
    },
    /** What the chat of the owner says about calls. */
    told: () =>
      work.ledger
        .replay("mac", 0)
        .events.flatMap((event) =>
          event.type === "AssistantTurnFinal" && event.source === "system"
            ? event.payload.text
            : [],
        ),
    reported: () =>
      work.ledger.database
        .query<{ reported: string | null }, []>("SELECT reported FROM incoming_calls")
        .all()
        .map(({ reported }) => reported),
  });
}
const isReported = (line: Awaited<ReturnType<typeof phoneLine>>, count = 1) =>
  until(() => line.reported().length === count && !line.reported().includes(null));

test("the owner gets what a caller wanted, with the conversation below it, and hears of it once", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const call = await line.ring();
  await call.say(...SAID);
  expect(line.told()).toEqual([]);
  await call.hangUp();
  await isReported(line);

  expect(line.told()).toEqual([expect.stringContaining(`Somebody called from ${NUMBER}.`)]);
  expect(line.told()[0]).toEndWith(REPORT);
  const [item, ...others] = line.items();
  expect(others).toEqual([]);
  expect(item).toMatchObject({
    kind: "call_summary",
    sessionId: "mac",
    callSessionId: "phone-line-1",
    title: `Call from ${NUMBER}`,
    summary: REPORT,
    priority: "high",
    state: "unread",
  });
  expect(item!.scrubbedTranscript?.map(({ role, text }) => `${role}: ${text}`)).toEqual(SAID);
  const response = await fetch(`http://127.0.0.1:${line.runtime.port}/v1/phone-inbox`);
  expect(await response.json()).toMatchObject({ unreadCount: 1 });

  const [next] = await line.mac.say("next", "Anything new?", [], []);
  expect(next!.text).toContain(REPORT);
  const [later] = await line.mac.say("later", "And the weather?", [], []);
  expect(later!.text.split("<<<caller")).toHaveLength(2);
  await line.restart();
  expect(line.told()).toHaveLength(1);
});

test.each([
  ["has nothing to say", async () => undefined],
  [
    "fails",
    async () => {
      throw new Error("Out of reach");
    },
  ],
  ["is missing", undefined],
])("the call itself is shown if its reader %s", async (_, read) => {
  const line = await phoneLine(read);
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  for (const turn of SAID) expect(line.told()[0]).toContain(turn.split(": ")[1]!);
  expect(line.told()[0]).toContain("> Caller: Buongiorno");
  expect(line.items()[0]!.scrubbedTranscript).toHaveLength(SAID.length);
});

test("a caller who hangs up without a word is told in a line, and alerts nobody", async () => {
  const line = await phoneLine(readsAs(REPORT));
  await (await line.ring({ number: null })).hangUp();
  await isReported(line);
  expect(line.told()).toHaveLength(1);
  expect(line.told()[0]).toContain("Somebody called without showing a number.");
  expect(line.told()[0]).toContain("None of their words were recorded.");
  expect(line.items()).toMatchObject([{ priority: "normal" }]);
});

test("an unwanted call is there to read, but alerts nobody and is not brought up", async () => {
  const line = await phoneLine(readsAs("Someone tried to sell you a boat.", true));
  const call = await line.ring();
  await call.say("caller: You have won a boat.");
  await call.hangUp();
  await isReported(line);
  expect(line.told()[0]).toEndWith("Someone tried to sell you a boat.");
  expect(line.items()).toMatchObject([{ priority: "normal" }]);
  const [next] = await line.mac.say("next", "Anything new?", [], []);
  expect(next!.text).not.toContain("boat");
});

test.each(["during the call", "while it is summed up"])(
  "a call is told once if the daemon stops %s",
  async (when) => {
    const [reading, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let isFirst = when === "while it is summed up";
    const line = await phoneLine(async () => {
      if (isFirst) {
        isFirst = false;
        reading.resolve();
        await release.promise;
      }
      return { report: REPORT, isSpam: false };
    });
    const call = await line.ring();
    await call.say(...SAID);
    if (isFirst) {
      await call.hangUp();
      await reading.promise;
    }
    await line.restart(() => {
      expect(line.told()).toEqual([]);
      release.resolve();
    });
    await isReported(line);
    expect(line.told()).toEqual([expect.stringContaining(REPORT)]);
    expect(line.items()).toHaveLength(1);
  },
);

test("a call from the number of an open errand says so and settles nothing", async () => {
  const line = await phoneLine(readsAs(REPORT, true));
  const errand = line.ledger.phoneErrands.createErrand({
    errandId: "lamp",
    originatingSessionId: "mac",
    venueName: "Bottega dei Limoni",
    normalizedPhone: NUMBER,
    goal: "Ask when the lamp is ready.",
    state: "awaiting_venue_callback",
    createdAt: new Date().toISOString(),
  });
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  expect(line.told()[0]).toContain("The number belongs to Bottega dei Limoni");
  expect(line.told()[0]).toContain("Ask when the lamp is ready.");
  expect(line.ledger.phoneErrands.getErrand("lamp")).toEqual(errand);
  // Whatever the reader made of it, they wait for this one.
  expect(line.items()).toMatchObject([{ priority: "high" }]);
});

test("a call that an errand has taken reports on itself", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const { phoneErrands } = line.ledger;
  phoneErrands.createErrand({
    errandId: "lamp",
    originatingSessionId: "mac",
    venueName: "Bottega dei Limoni",
    normalizedPhone: NUMBER,
    goal: "Ask when the lamp is ready.",
    state: "awaiting_owner_input",
    createdAt: new Date().toISOString(),
  });
  const call = await line.ring();
  await call.say(...SAID);
  const at = new Date().toISOString();
  phoneErrands.recordAttemptIfAbsent({
    errandId: "lamp",
    direction: "inbound",
    phoneSessionId: "phone-line-1",
    startedAt: at,
    endedAt: at,
    connected: true,
    createdAt: at,
  });
  await call.hangUp();
  await isReported(line);
  expect(line.reported()).toEqual(["errand"]);
  expect(line.told()).toEqual([]);
});

test("a call that the owner had made is not one that came in", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const call = await line.ring({ callDirection: "outbound" });
  await call.say(...SAID);
  await call.hangUp();
  await line.restart();
  expect(line.reported()).toEqual([]);
  expect(line.told()).toEqual([]);
});

test("what was tried as the passphrase is neither repeated nor read", async () => {
  const read: unknown[] = [];
  const line = await phoneLine(async (call) => void read.push(call), {
    phoneLinePassphrase: {
      hasPassphrase: async () => true,
      verifySpokenUtterance: async () => false,
      scrubPassphrase: async (text: string) => text,
    } as unknown as PhoneLinePassphraseStore,
  });
  const { revision, ...settings } = line.ledger.phoneLineSettings();
  line.ledger.setPhoneLineSettings(revision, { ...settings, ownerPhoneNumbers: [NUMBER] });
  const call = await line.ring();
  await call.say("caller: Is it the purple teapot?");
  await call.hangUp();
  await isReported(line);
  expect(read).toEqual([]);
  expect(line.told()[0]).toContain("one of your own numbers");
  expect(JSON.stringify([line.told(), line.items()])).not.toContain("teapot");
});

test("the owner reads it in the language of their conversation", async () => {
  const asked: string[] = [];
  const line = await phoneLine(
    async ({ assistant }, locale) => {
      asked.push(assistant, locale);
      return { report: "La lámpara está lista.", isSpam: false };
    },
    { persona: "marta" },
  );
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  expect(asked).toEqual(["Renata Valli", "es-ES"]);
  expect(line.told()[0]).toStartWith(`Ha llamado alguien desde el ${NUMBER}.`);
  expect(line.items()[0]!.title).toBe(`Llamada de ${NUMBER}`);
});

test("the reader is asked in the owner's language and answers in JSON", async () => {
  const asked: string[] = [];
  const answers = ['```json\n{"isSpam":false,"report":" Ready. "}\n```', "Ready.", undefined];
  const read = createIncomingCallReader({
    ask: async (system, prompt) => {
      asked.push(system, prompt);
      return answers.shift();
    },
  });
  const call = { callClock: "now", assistant: "Renata Valli", number: null, turns: [] };
  expect(await read(call, "es-ES", "phone")).toEqual({ isSpam: false, report: "Ready." });
  expect(asked[0]).toContain("Spanish");
  expect(asked[0]).toContain("Renata Valli answered");
  expect(JSON.parse(asked[1]!)).toEqual(call);
  // An answer in another form is no summary, so the call itself is shown.
  expect(read(call, "en", "phone")).rejects.toThrow();
  expect(await read(call, "en", "phone")).toBeUndefined();
});
