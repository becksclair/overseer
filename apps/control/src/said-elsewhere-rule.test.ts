import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limitCall } from "./call-limits.ts";
import {
  CallOffer,
  forgetCallTold,
  forgetLateResults,
  recordCallTold,
  recordLateResult,
  snapshotBasis,
} from "./call-reads.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  beginDeletion,
  epochOf,
  exchange,
  excludeTask,
  reset,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";
import { openSaid, readSaidElsewhere, readTypedElsewhere } from "./said-elsewhere.ts";
import { clearTurn, LATER_WORDS_NOT_SHOWN, recordSources } from "./source-labels.ts";

/**
 * Requests and calls in a random order, compared with a small model of what each thread should know:
 * nothing that was taken back, all that can be told, and that once, or once more with the sign that
 * something follows which is not shown. A seed gives the same order every time. To run others:
 * `SAID_SEEDS=1000-1999 bun test apps/control/src/said-elsewhere-rule.test.ts`.
 */
const SEEDS = (
  process.env.SAID_SEEDS ??
  // The last three tell calls something in a way that is rare: by a task without its reply, by a late
  // result that comes before the call, and by one from before a Reset.
  "1-30,54,288,96"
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
  /** The thread that gave this answer, and the last prompt that it had by then. */
  answeredBy?: { thread: string; prompt: number };
  isOwner: boolean;
  /** `waiting` for a verdict can still become `shown`. The other two are final. */
  state: "shown" | "waiting" | "hidden";
};
/** What a call was told, or the next one of a session will be. */
type Knowing = {
  /** With when it was first told each. */
  knows: Map<Fact, number>;
  isClosed: boolean;
  /** Her replies from then on are kept out. */
  keptOutFrom: number;
};
type Call = Knowing & {
  sessionId: string;
  leg: string;
  callId: string;
  isUp: boolean;
  /** Turns that may be about a screen. */
  undecided: Set<Fact>;
};

const knowingNothing = (): Knowing => ({
  knows: new Map(),
  isClosed: false,
  keptOutFrom: Infinity,
});

class Model {
  readonly facts: Fact[] = [];
  readonly calls: Call[] = [];
  /**
   * What each thread was told, and in which prompt, also by one that was lost: the work may have had
   * it. Once something is taken back, the thread loses all that it was told from there on.
   */
  readonly reads = new Map<string, Map<Fact, number>>();
  /** What a late result told the next call of a session, before that has started. */
  readonly next = new Map<string, Knowing>();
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

  /** What the thread behind an answer knew as it gave it, and did not lose since. */
  behind({ sessionId, at, answeredBy }: Fact): Fact[] {
    if (!answeredBy) return [];
    const reads = [...(this.reads.get(answeredBy.thread) ?? [])];
    return [
      ...reads.flatMap(([fact, prompt]) => (prompt <= answeredBy.prompt ? fact : [])),
      ...this.facts.filter((fact) => fact.sessionId === sessionId && !fact.call && fact.at < at),
    ];
  }

  /** It is told these. It can repeat all that the thread behind an answer knew. */
  tell(listener: Knowing, facts: readonly Fact[]): void {
    for (const fact of new Set(facts.flatMap((told) => [told, ...this.behind(told)])))
      if (fact.state === "shown" && fact.call !== listener && !listener.knows.has(fact))
        listener.knows.set(fact, this.now + 1);
  }

  /** A call that knows one of these cannot unlearn it. */
  takeBack(facts: readonly Fact[], isCleared: boolean): void {
    for (const fact of facts) fact.state = "hidden";
    for (const reads of this.reads.values()) {
      const from = Math.min(...facts.map((fact) => reads.get(fact) ?? Infinity));
      for (const [fact, prompt] of reads) if (prompt >= from) reads.delete(fact);
    }
    for (const call of [...this.next.values(), ...this.calls.filter(({ isUp }) => isUp)]) {
      const since = facts.map((fact) => call.knows.get(fact) ?? Infinity);
      const from = Math.min(...since);
      if (from === Infinity || call.isClosed) continue;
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
  const waiting = new Set<string>();
  const lost = new Set<string>();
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
    // Without a record of what it was told, a call is not limited once that is taken back.
    const limitsOf = ledger.database.query<{ cause: string }, [string, string]>(`
      SELECT l.cause FROM hindsight_call_limits l LEFT JOIN voice_call_usage u
        ON u.voice_session_id = l.session_id AND u.provider_session_id = l.provider_session_id
      WHERE l.session_id = ? AND COALESCE(u.logical_call_id, l.provider_session_id) = ?
    `);
    const known: [string, string, Knowing][] = [
      ...model.calls.flatMap((call): [string, string, Knowing][] =>
        call.isUp ? [[call.sessionId, call.callId, call]] : [],
      ),
      ...[...model.next].map(([sessionId, told]): [string, string, Knowing] => [
        sessionId,
        "next-call",
        told,
      ]),
    ];
    for (const [sessionId, callId, { isClosed, keptOutFrom }] of known) {
      const causes = limitsOf.all(sessionId, callId).map(({ cause }) => cause);
      const [hasReset, isHeldBack] = [causes.includes("reset"), causes.includes("context")];
      const isAsExpected =
        hasReset === isClosed && (isClosed || isHeldBack === keptOutFrom < Infinity);
      if (!isAsExpected)
        failures.push(`${sessionId} ${callId} is limited by ${causes.join() || "nothing"}`);
    }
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
    const reads = model.reads.get(threadOf(session)) ?? new Map<Fact, number>();
    model.reads.set(threadOf(session), reads);
    for (const fact of knownIn(session)) if (!reads.has(fact)) reads.set(fact, count);
    const text = promptsOf(session)
      .map((prompt) => prompt.text)
      .join("\n");
    for (const fact of model.facts) {
      const times = text.split(fact.words).length - 1;
      // Words that others followed since, which are not shown, come a second time to say so. What a
      // lost prompt said of that is said again.
      const signed = text.split(`${fact.words} ${LATER_WORDS_NOT_SHOWN}`).length - 1;
      if (times - signed > 1 || signed > 1 + lost.size)
        failures.push(`${session} was told ${times} times: ${fact.words}`);
      const isFollowed = model.facts.some(
        ({ sessionId, call, isOwner, at }) =>
          sessionId === fact.sessionId && call && isOwner && at > fact.at,
      );
      if (signed > 0 && !(fact.isOwner && isFollowed))
        failures.push(`${session} was told that something follows: ${fact.words}`);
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
    forgetLateResults(ledger.database, sessionId);
    model.next.delete(sessionId);
    const call = callOf(sessionId);
    if (call) call.isClosed = true;
    model.takeBack(
      model.facts.filter((fact) => fact.sessionId === sessionId),
      true,
    );
  };

  /** A task that the thread of a session does. */
  const work = (sessionId: string) => {
    const request = model.add({ sessionId, id: "", isOwner: true });
    const answeredBy = { thread: threadOf(sessionId), prompt: count };
    const answer = model.add({ sessionId, id: "", isOwner: false, answeredBy });
    request.id = answer.id = exchange(ledger, sessionId, request.words, answer.words);
    recordTaskSources(ledger.database, sessionId, answer.id, []);
    return [request, answer];
  };

  const events = {
    type() {
      work(pick(sessions)!);
    },
    send() {
      ask(reader());
    },
    queue() {
      const sessionId = reader();
      waiting.add(ask(sessionId));
    },
    /** One that waits is never sent. The others may have been told less because of it. */
    fail() {
      const commandId = pick([...waiting]);
      if (!commandId) return;
      waiting.delete(commandId);
      lost.add(commandId);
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
      const later = { callId: undefined };
      const { snapshot: whole } = ledger.captureContextSnapshot(
        {
          snapshotId: `start-${count}`,
          voiceSessionId: sessionId,
          connectionEpoch: epochOf(ledger, sessionId),
          expectedThreadGeneration: generationOf(sessionId),
          expectedContextEpoch: ledger.operatorGeneration(sessionId)!.contextEpoch,
        },
        later,
      );
      // There is only so much room, and other things can take it.
      const [dialogue, tasks] = [whole.dialogue, whole.tasks].map((items) =>
        items.slice(Math.floor(random() * (items.length + 1))),
      ) as [typeof whole.dialogue, typeof whole.tasks];
      const start = snapshotBasis(ledger.database, sessionId, { dialogue, tasks });
      offer.record({ ...start, pieces: [...start.pieces, ...(typed?.given ?? [])] });
      const call: Call = {
        sessionId,
        leg: `leg-${count}`,
        callId,
        isUp: true,
        ...(model.next.get(sessionId) ?? knowingNothing()),
        undecided: new Set(),
      };
      model.next.delete(sessionId);
      const own = JSON.stringify([dialogue, tasks]);
      const given = model.facts.filter(({ words }) => `${typed?.text} ${own}`.includes(words));
      for (const { words, state, isOwner } of given)
        if (state !== "hidden") continue;
        else if (!own.includes(words)) failures.push(`a call was told: ${words}`);
        // Its own session keeps what the others are not told, and so the call is not told on.
        else if (!isOwner) call.keptOutFrom = Math.min(call.keptOutFrom, model.now + 1);
      model.tell(call, given);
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
      if (!call) return;
      const done = work(call.sessionId);
      recordCallTold(ledger.database, call, { tasks: [done[0]!.id] });
      model.tell(call, done);
    },
    /** A client is given a result that its call did not wait for. */
    lateResult() {
      const sessionId = pick(sessions)!;
      const done = work(sessionId);
      const call = callOf(sessionId);
      recordLateResult(ledger.database, { sessionId, callId: call?.callId }, [done[0]!.id]);
      if (!call && !model.next.has(sessionId)) model.next.set(sessionId, knowingNothing());
      model.tell(call ?? model.next.get(sessionId)!, done);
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
      model.next.delete(sessionId);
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
    lateResult: 1,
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
