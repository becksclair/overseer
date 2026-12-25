import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limitCall } from "./call-limits.ts";
import { CallOffer, forgetCallTold, recordCallTold } from "./call-reads.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  beginDeletion,
  exchange,
  excludeTask,
  reset,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";
import { openSaid, readSaidElsewhere, readTypedElsewhere } from "./said-elsewhere.ts";
import { clearTurn, recordSources } from "./source-labels.ts";

/**
 * Requests and calls in a random order, compared with a small model of what each thread should know:
 * nothing that was taken back, all that can be told, and that once. A seed gives the same order every
 * time. To run others: `SAID_SEEDS=1000-1999 bun test apps/control/src/said-elsewhere-rule.test.ts`.
 */
const SEEDS = (
  process.env.SAID_SEEDS ??
  // In the last two, a prompt is lost after another one told what had become clear meanwhile.
  "1-30,455,689"
)
  .split(",")
  .flatMap((range) => {
    const [first, last = first] = range.split("-").map(Number) as [number, number?];
    return Array.from({ length: last! - first + 1 }, (_, index) => first + index);
  });
const EVENTS = 60;

/** The same numbers for the same seed (mulberry32). */
function randomness(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

type Fact = {
  words: string;
  at: number;
  sessionId: string;
  /** The task that it was typed in, or the turn of a call. */
  id: string;
  call?: Call;
  isOwner: boolean;
  /** `waiting` for a verdict can still become `shown`. The other two are final. */
  state: "shown" | "waiting" | "hidden";
};
type Call = {
  sessionId: string;
  leg: string;
  callId: string;
  isUp: boolean;
  /** What it was told, and when first. */
  knows: Map<Fact, number>;
  isClosed: boolean;
  /** Her replies from then on are kept out. */
  keptOutFrom: number;
  /** Turns that may be about a screen. */
  undecided: Set<Fact>;
};

class Model {
  readonly facts: Fact[] = [];
  readonly calls: Call[] = [];
  now = 0;

  /** Whether a call lets others hear a turn of it. */
  stateOn(call: Call, isOwner: boolean, at: number): Fact["state"] {
    if (call.isClosed || (!isOwner && at >= call.keptOutFrom)) return "hidden";
    return !isOwner && [...call.undecided].some((turn) => turn.at <= at) ? "waiting" : "shown";
  }

  add(fact: Omit<Fact, "at" | "words" | "state">, state: Fact["state"] = "shown"): Fact {
    const at = ++this.now;
    const added = { ...fact, at, state, words: `Fact ${at} of ${fact.sessionId}.` };
    this.facts.push(added);
    return added;
  }

  /** A call that knows one of these cannot unlearn it. */
  takeBack(facts: readonly Fact[], isCleared: boolean): void {
    for (const fact of facts) fact.state = "hidden";
    for (const call of this.calls) {
      const since = facts.map((fact) => call.knows.get(fact) ?? Infinity);
      const from = Math.min(...since);
      if (!call.isUp || from === Infinity || call.isClosed) continue;
      if (isCleared) call.isClosed = true;
      else call.keptOutFrom = Math.min(call.keptOutFrom, from);
      const affected = this.facts.filter(
        (fact) =>
          fact.call === call &&
          fact.state !== "hidden" &&
          (isCleared || (!fact.isOwner && fact.at >= from)),
      );
      this.takeBack(affected, isCleared);
    }
  }
}

const folders: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function run(seed: number): string[] {
  const random = randomness(seed);
  const pick = <T>(from: readonly T[]): T | undefined => from[Math.floor(random() * from.length)];
  const folder = mkdtempSync(join(tmpdir(), "said-elsewhere-"));
  folders.push(folder);
  setSystemTime(new Date("2026-11-20T14:00:00.000Z"));
  let ledger = new Ledger(join(folder, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  const model = new Model();
  const sessions = ["mac", "phone", "garden"];
  for (const session of sessions) startSession(ledger, session);
  const log: string[] = [];
  const failures: string[] = [];
  let count = 0;

  const generationOf = (session: string) => ledger.operatorGeneration(session)!.threadGeneration;
  const threadOf = (session: string) => `${session}/${generationOf(session)}`;
  /** One thread is asked more than the others, so that much happens to it. */
  const reader = () => (random() < 0.6 ? "mac" : pick(sessions)!);
  const callOf = (session: string) =>
    model.calls.find((call) => call.isUp && call.sessionId === session);

  /** The prompts of a thread, with what is left of each after something was taken back. */
  type Prompt = { commandId: string; told?: unknown; text: string };
  /** Prompts that wait to be sent, and those that never were. */
  const waiting = new Map<string, string>();
  const lost = new Set<string>();
  const lostIn = new Set<string>();
  const promptsOf = (session: string): Prompt[] =>
    ledger.database
      .query<{ payload: string }, [string, number]>(`
        SELECT payload FROM brain_transcript_entries
        WHERE voice_session_id = ? AND thread_generation = ? ORDER BY sequence
      `)
      .all(session, generationOf(session))
      .map(({ payload }) => JSON.parse(payload))
      .filter(({ commandId }) => !lost.has(commandId))
      .map(({ commandId, told, message }) => ({
        commandId,
        told,
        text: message.content.map(({ text }: { text: string }) => text).join("\n"),
      }));
  const knownIn = (session: string) => {
    const text = promptsOf(session)
      .map((prompt) => prompt.text)
      .join("\n");
    return model.facts.filter(({ words }) => text.includes(words));
  };

  const check = () => {
    for (const session of sessions)
      for (const { words, state } of knownIn(session))
        if (state !== "shown") failures.push(`${session} still has: ${words}`);
  };
  /** What a thread is told now, compared with all that it should have then. */
  const ask = (session: string): string => {
    const isOnCall = callOf(session) !== undefined;
    const late = readSaidElsewhere(
      ledger.database,
      { sessionId: session, threadId: threadOf(session), withoutOwnCalls: isOnCall },
      promptsOf(session).flatMap(({ told }) => told ?? []),
    );
    const commandId = `command-${++count}`;
    ledger.database
      .query(`
        INSERT INTO brain_transcript_entries
        SELECT ?1, ?2, coalesce(max(sequence), 0) + 1, 'admission', ?3, NULL, NULL, ?4
        FROM brain_transcript_entries WHERE voice_session_id = ?1 AND thread_generation = ?2
      `)
      .run(
        session,
        generationOf(session),
        JSON.stringify({
          commandId,
          ...(late?.told !== undefined && { told: late.told }),
          message: {
            role: "user",
            content: ["A question", ...(late?.text ? [late.text] : [])].map((text) => ({
              type: "text",
              text,
            })),
            timestamp: Date.now(),
          },
        }),
        new Date().toISOString(),
      );
    const text = promptsOf(session)
      .map((prompt) => prompt.text)
      .join("\n");
    for (const fact of model.facts) {
      const times = text.split(fact.words).length - 1;
      if (times > 1) failures.push(`${session} was told ${times} times: ${fact.words}`);
      const isKnown = fact.sessionId === session && (!fact.call || (isOnCall && times === 0));
      if (times === 0 && fact.state === "shown" && !isKnown)
        failures.push(`${session} was not told: ${fact.words}`);
    }
    return commandId;
  };

  const turnOn = (call: Call, isOwner: boolean, isUndecided = false) => {
    const id = `voice:${call.leg}:${isOwner ? "user" : "assistant"}:${++count}`;
    const fact = model.add({ sessionId: call.sessionId, id, call, isOwner }, "waiting");
    if (isUndecided) {
      call.undecided.add(fact);
      limitCall(ledger.database, call.sessionId, call.leg, { turnId: id });
    }
    append(ledger, call.sessionId, {
      eventId: id,
      source: "openai",
      type: isOwner ? "UserTurnFinal" : "AssistantTurnFinal",
      payload: { turnId: id, text: fact.words },
      ingestionPolicy: isUndecided ? "exclude" : "eligible",
    });
    if (!isUndecided) {
      recordSources(ledger.database, call.sessionId, id, []);
      fact.state = model.stateOn(call, isOwner, fact.at);
    }
    return fact;
  };
  const undecided = () =>
    model.calls.flatMap((call) => [...call.undecided].map((turn) => ({ call, turn })));

  const clear = (sessionId: string) => {
    tick();
    reset(ledger, sessionId);
    const call = callOf(sessionId);
    if (call) call.isClosed = true;
    model.takeBack(
      model.facts.filter((fact) => fact.sessionId === sessionId),
      true,
    );
  };

  const events = {
    type() {
      const sessionId = pick(sessions)!;
      const [ask_, answer] = [
        model.add({ sessionId, id: "", isOwner: true }),
        model.add({ sessionId, id: "", isOwner: false }),
      ];
      ask_.id = answer.id = exchange(ledger, sessionId, ask_.words, answer.words);
      recordTaskSources(ledger.database, sessionId, answer.id, []);
    },
    send() {
      ask(reader());
    },
    queue() {
      const sessionId = reader();
      waiting.set(ask(sessionId), threadOf(sessionId));
    },
    /** One that waits is never sent. The others may have been told less because of it. */
    fail() {
      const [commandId, threadId] = pick([...waiting]) ?? [];
      if (!commandId || !threadId) return;
      waiting.delete(commandId);
      lost.add(commandId);
      lostIn.add(threadId);
    },
    speak() {
      const call = pick(model.calls.filter(({ isUp }) => isUp));
      if (call) turnOn(call, random() < 0.5);
    },
    wonder() {
      const call = pick(model.calls.filter(({ isUp }) => isUp));
      if (!call) return;
      turnOn(call, true, true);
      if (random() < 0.7) turnOn(call, false);
    },
    verdict() {
      const { call, turn } = pick(undecided()) ?? {};
      if (!call || !turn) return;
      // A turn that was about the screen goes on limiting its call.
      if (random() < 0.3) {
        turn.state = "hidden";
        return;
      }
      if (turn.state === "hidden") return;
      call.undecided.delete(turn);
      clearTurn(ledger.database, call.sessionId, call.leg, turn.id);
      ledger.setEventIngestionPolicy(turn.id, "eligible");
      recordSources(ledger.database, call.sessionId, turn.id, []);
      turn.state = call.isClosed ? "hidden" : "shown";
      for (const fact of model.facts)
        if (fact.call === call && fact.state === "waiting" && !call.undecided.has(fact))
          fact.state = model.stateOn(call, fact.isOwner, fact.at);
    },
    /** Something that was told turns out to be about a camera or a screen. */
    lateVerdict() {
      const shown = model.facts.filter(({ state }) => state === "shown");
      const onCalls = shown.filter((fact) =>
        model.calls.some((call) => call.isUp && call.knows.has(fact)),
      );
      const fact = pick(onCalls.length > 0 && random() < 0.7 ? onCalls : shown);
      if (!fact) return;
      if (fact.call) {
        ledger.setEventIngestionPolicy(fact.id, "exclude");
        model.takeBack([fact], false);
        return;
      }
      const isWhole = random() < 0.5;
      if (isWhole) excludeTask(ledger, fact.sessionId, fact.id);
      else recordTaskSources(ledger.database, fact.sessionId, fact.id, "kept-out");
      model.takeBack(
        model.facts.filter(({ id, isOwner }) => id === fact.id && (isWhole || !isOwner)),
        false,
      );
    },
    call() {
      const sessionId = reader();
      const before = callOf(sessionId);
      if (before) return;
      const typed = readTypedElsewhere(ledger.database, { sessionId, allowOutside: true });
      const callId = `call-${++count}`;
      const offer = new CallOffer(ledger.database, sessionId, undefined);
      offer.record(typed?.given ?? []);
      const call: Call = {
        sessionId,
        leg: `leg-${count}`,
        callId,
        isUp: true,
        knows: new Map(),
        isClosed: false,
        keptOutFrom: Infinity,
        undecided: new Set(),
      };
      for (const fact of model.facts)
        if (typed?.text.includes(fact.words)) {
          if (fact.state !== "shown") failures.push(`a call was told: ${fact.words}`);
          call.knows.set(fact, model.now + 1);
        }
      model.calls.push(call);
      // Something can be taken back between the offer and its answer. The runtime gives up a call whose
      // own session is Reset by then.
      const between = random();
      if (between < 0.2) events.lateVerdict();
      else if (between < 0.4) clear(pick(sessions.filter((other) => other !== sessionId))!);
      ledger.usage.upsertVoiceUsage({
        voiceSessionId: sessionId,
        providerSessionId: call.leg,
        logicalCallId: callId,
        seconds: 1,
      });
      offer.accept(callId);
    },
    /** The Brain of its session answers with what the thread knows. */
    delegate() {
      const call = pick(model.calls.filter(({ isUp }) => isUp));
      // What a lost prompt brought counts as read too, so the call would be limited for more.
      if (!call || lostIn.has(threadOf(call.sessionId))) return;
      recordCallTold(ledger.database, call, [], [threadOf(call.sessionId)]);
      for (const fact of knownIn(call.sessionId))
        if (fact.call !== call && !call.knows.has(fact)) call.knows.set(fact, model.now + 1);
    },
    hangUp() {
      const call = pick(model.calls.filter(({ isUp }) => isUp));
      if (!call) return;
      call.isUp = false;
      forgetCallTold(ledger.database, call);
    },
    restart() {
      ledger.close();
      ledger = new Ledger(join(folder, "ledger.sqlite"));
      ledger.operatorDriver = "brain";
    },
    reset() {
      clear(pick(sessions)!);
    },
    delete() {
      const sessionId = sessions.at(-1)!;
      tick();
      const complete = beginDeletion(ledger, "mac", sessionId);
      const call = callOf(sessionId);
      if (call) call.isUp = false;
      model.takeBack(
        model.facts.filter((fact) => fact.sessionId === sessionId),
        true,
      );
      if (random() < 0.5) complete();
      sessions.splice(-1, 1, `garden-${++count}`);
      startSession(ledger, sessions.at(-1)!);
    },
    /** All of the time there was, as one page. */
    open() {
      const session = pick(sessions)!;
      const page = openSaid(
        ledger.database,
        { sessionId: session, threadId: undefined },
        `said_0_${(Date.now() + 1).toString(36)}`,
        (text) => ({
          excerpt: text,
          truncated: false,
          range: { from: 0, to: text.length, total: text.length },
        }),
      );
      for (const { words, state, sessionId, call } of model.facts) {
        const isThere = page?.excerpt.includes(words) ?? false;
        if (isThere && state !== "shown") failures.push(`${session} opened: ${words}`);
        if (!isThere && state === "shown" && (call || sessionId !== session))
          failures.push(`${session} cannot open: ${words}`);
      }
    },
  };
  /** How often each is tried. The ones that take everything away are rare. */
  const weights: Record<keyof typeof events, number> = {
    type: 2,
    send: 3,
    queue: 3,
    fail: 2,
    speak: 3,
    wonder: 2,
    verdict: 3,
    lateVerdict: 2,
    call: 3,
    delegate: 2,
    hangUp: 2,
    restart: 0.5,
    open: 0.5,
    reset: 0.3,
    delete: 0.3,
  };
  // Each seed has its own mix, since with all of them alike most would only undo one another.
  const mix = Object.entries(events).map(([name, happen]) => ({
    happen,
    name,
    weight: weights[name as keyof typeof events] * random(),
  }));
  const total = mix.reduce((sum, { weight }) => sum + weight, 0);
  const next = () => {
    let left = random() * total;
    return mix.find(({ weight }) => (left -= weight) < 0) ?? mix[0]!;
  };

  try {
    for (let step = 0; step < EVENTS && failures.length === 0; step += 1) {
      tick();
      const { name, happen } = next();
      log.push(name);
      happen();
      check();
    }
    for (const session of sessions) if (failures.length === 0) ask(session);
    return failures.length > 0 ? [`seed ${seed}: ${failures.join(" ")}`, log.join(" > ")] : [];
  } finally {
    ledger.close();
  }
}

test("a thread is told what can be told, once, whatever the order of events", () => {
  expect(SEEDS.flatMap(run)).toEqual([]);
}, 600_000);
