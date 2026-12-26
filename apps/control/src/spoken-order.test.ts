import { afterEach, beforeEach, expect, test } from "bun:test";
import { voiceTurnId, voiceTurnLeg } from "@overseer/protocol";
import { CallRecords } from "./call-records.ts";
import { Ledger } from "./ledger.ts";
import { append, startSession } from "./main-conversation-fixture.ts";
import { inSpokenOrder } from "./spoken-order.ts";

const START = Date.parse("2026-05-01T10:00:00.000Z");
const iso = (ms: number) => new Date(START + ms).toISOString();

let ledger: Ledger;
let records: CallRecords;
beforeEach(() => {
  ledger = new Ledger(":memory:");
  records = new CallRecords(ledger.database);
});
afterEach(() => ledger.close());

/** Times are in milliseconds since the start of the timeline. */
type Call = { leg: string; began: number; ended: number };
type Turn = { leg: string; role?: "user" | "assistant"; startMs: number };
type Entry = { at: number; text: string; said?: Turn };

/** Records a timeline and reads it back, oldest first. */
function read(sessionId: string, calls: readonly Call[], entries: readonly Entry[]) {
  startSession(ledger, sessionId);
  for (const { leg, began, ended } of calls) {
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: sessionId,
      providerSessionId: leg,
      firstSeenAt: iso(began),
    });
    records.open(sessionId, leg, iso(began), false);
    records.end(sessionId, leg, iso(ended), false);
  }
  for (const { at, text, said } of entries.toSorted((a, b) => a.at - b.at))
    append(ledger, sessionId, {
      ...(said && { eventId: voiceTurnId(said.leg, said.role ?? "user", said.startMs) }),
      type: said?.role === "assistant" || !said ? "AssistantTurnFinal" : "UserTurnFinal",
      payload: { turnId: text, text },
      createdAt: iso(at),
    });
  const { events } = ledger.replay(sessionId, 0);
  const text = (event: (typeof events)[number]) =>
    event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal"
      ? [{ text: event.payload.text, leg: voiceTurnLeg(event.eventId) }]
      : [];
  return {
    recorded: events.flatMap(text),
    order: [...inSpokenOrder(ledger.database, sessionId, events.toReversed())]
      .toReversed()
      .flatMap(text),
  };
}

test("a job result during the call leaves late words before the answers that followed them", () => {
  const leg = "first";
  const { order } = read(
    "chat",
    [{ leg, began: 0, ended: 10_000 }],
    [
      { at: 1_000, text: "My sister lands on Friday.", said: { leg, startMs: 100 } },
      { at: 5_000, text: "Actually no, tell her nothing.", said: { leg, startMs: 4_000 } },
      { at: 7_000, text: "The cake is ordered." },
      { at: 12_000, text: "And tell her that", said: { leg, startMs: 2_000 } },
      { at: 12_001, text: "I will.", said: { leg, role: "assistant", startMs: 3_000 } },
    ],
  );
  expect(order.map(({ text }) => text)).toEqual([
    "My sister lands on Friday.",
    "And tell her that",
    "I will.",
    "Actually no, tell her nothing.",
    "The cake is ordered.",
  ]);
});

test("a late no comes after the written yes that it takes back, also if the audio began late", () => {
  const leg = "first";
  const { order } = read(
    "chat",
    [{ leg, began: 0, ended: 10_000 }],
    [
      // The provider counts from four seconds after the leg was known here.
      { at: 4_200, text: "Shall I book it?", said: { leg, role: "assistant", startMs: 100 } },
      { at: 6_500, text: "Yes, do it." },
      { at: 13_000, text: "No, leave it.", said: { leg, startMs: 5_000 } },
    ],
  );
  expect(order.map(({ text }) => text)).toEqual([
    "Shall I book it?",
    "Yes, do it.",
    "No, leave it.",
  ]);
});

/** The same numbers for the same seed. */
function randomness(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

test("however late words are recorded, they are read in the order in which they were said", () => {
  let moved = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const random = randomness(seed);
    const calls: Call[] = [];
    const entries: Entry[] = [];
    const saidAt = new Map<string, number>();
    let now = 0;
    for (let index = 0; index < 1 + random(3); index++) {
      const leg = `${seed}-${index}`;
      const began = (now += 1 + random(3_000));
      // The provider's clock can start before or after the leg is known here.
      const offset = random(8_000) - 3_000;
      let startMs = 0;
      const turns = Array.from({ length: 1 + random(6) }, () => ({
        startMs: (startMs += 1 + random(3_000)),
        spoken: Math.max(began, began + offset + startMs) + 1,
      }));
      const ended = (now = Math.max(...turns.map(({ spoken }) => spoken)) + 1 + random(3_000));
      calls.push({ leg, began, ended });
      for (const { startMs: start, spoken } of turns) {
        const text = `${index} ${start}`;
        saidAt.set(text, spoken);
        entries.push({
          // Some are judged at once, some later in the call, and some after it.
          at: spoken + [0, 0, random(ended - spoken), random(15_000)][random(4)]!,
          text,
          said: { leg, role: random(2) ? "user" : "assistant", startMs: start },
        });
      }
    }
    for (let index = 0; index < random(6); index++) {
      const at = random(now + 3_000);
      entries.push({ at, text: `written at ${at}` });
    }

    const { recorded, order } = read(`timeline-${seed}`, calls, entries);
    const texts = order.map(({ text }) => text);
    const spoken = order.filter(({ leg }) => leg).map(({ text }) => text);
    const said = spoken.toSorted((a, b) => {
      const [callA, startA] = a.split(" ").map(Number) as [number, number];
      const [callB, startB] = b.split(" ").map(Number) as [number, number];
      return callA - callB || startA - startB;
    });
    expect({ seed, spoken }).toEqual({ seed, spoken: said });
    // Nothing is lost, and what was written keeps its order.
    expect(texts.toSorted()).toEqual(entries.map(({ text }) => text).toSorted());
    const written = (list: typeof order) => list.filter(({ leg }) => !leg);
    expect(written(order)).toEqual(written(recorded));
    // Nobody reads words before a message that was already there when they were said.
    const tooEarly = entries.flatMap(({ at, text, said: turn }) =>
      turn
        ? []
        : texts
            .slice(0, texts.indexOf(text))
            .filter((words) => (saidAt.get(words) ?? 0) > at)
            .map((words) => ({ words, text })),
    );
    expect({ seed, tooEarly }).toEqual({ seed, tooEarly: [] });
    // What was written before or after a call stays there.
    for (const { at, text } of entries.filter((entry) => !entry.said))
      for (const { leg, began, ended } of calls) {
        const places = order.flatMap((entry, place) => (entry.leg === leg ? [place] : []));
        const place = texts.indexOf(text);
        if (at > ended)
          expect({ seed, late: place < places.at(-1)! }).toEqual({ seed, late: false });
        if (at < began) expect({ seed, early: place > places[0]! }).toEqual({ seed, early: false });
      }
    const isInOrder = Bun.deepEquals(
      recorded.filter(({ leg }) => leg),
      order.filter(({ leg }) => leg),
    );
    if (!isInOrder) moved++;
  }
  expect(moved).toBeGreaterThan(100);
});
