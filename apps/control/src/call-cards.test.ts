import { afterEach, describe, expect, jest, onTestFinished, setSystemTime, test } from "bun:test";
import type { OperatorContract } from "@overseer/operator-contract";
import {
  callUsageRollupSchema,
  conversationPageSchema,
  conversationUpdatesSchema,
  type EventEnvelope,
  type SessionCall,
  type Sources,
} from "@overseer/protocol";
import type { MemoryObserver } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { CallEpisodeStore } from "./call-episodes.ts";
import { CallRecords, purgeCallRecords } from "./call-records.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { connectCall, delegate, toldOn } from "./conversation-fixture.ts";
import { Ledger } from "./ledger.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";
import { append, exchange, reset, startSession, tick } from "./main-conversation-fixture.ts";
import { noteWork } from "./requests.ts";
import { resetCommand } from "./runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { SAID_IN_PRIVATE } from "./source-labels.ts";

afterEach(() => void setSystemTime());

const SESSION = "sess-cards";
const RECAP = "They settled the ferry and left the hotel open.";
const BRIEF = "You settled on the nine o'clock ferry to Port Ellen. The hotel is still open.";

const written = async () => ({ summary: RECAP, ownerBrief: BRIEF });

/** As a daemon leaves them that kept the whole conversation out of memory. */
const keepCallsOut = ({ database }: Ledger) =>
  database.query("UPDATE call_records SET private = 1 WHERE voice_session_id = ?").run(SESSION);

/** A daemon whose Brain answers the closing request of a call with `reply`. */
async function daemon(ledger = new Ledger(":memory:")) {
  const instructions: string[] = [];
  /** What each call was given of what was said before, oldest first. */
  const histories: string[][] = [];
  const requests: string[] = [];
  const excluded = new Set<string>();
  let reply: (request: string) => Promise<unknown> = written;
  /** What the owner heard, by a piece of the answer she told. */
  let heard: readonly string[] = [];
  const judged: string[] = [];
  let opening: Promise<void> | undefined;
  let lastWords: Promise<void> | undefined;
  let connecting: Promise<void> | undefined;
  let connects = 0;
  let observer: MemoryObserver | undefined;
  /** What the call was each time that memory heard of new words. */
  const spoke: ("open" | "closed")[] = [];
  let leg = ledger.database.query("SELECT 1 FROM voice_call_usage").all().length;
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    isSessionExcludedFromHindsight: (sessionId) => excluded.has(sessionId),
    hindsight: {
      bind: () => ({
        tools: [],
        invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
      }),
      spoke: (sessionId) => void spoke.push(runtime.openCall(sessionId) ? "open" : "closed"),
    },
    openAiRealtime: {
      async createCall(start: {
        persona: { effectiveLiveInstructions: string };
        contextSnapshot?: { dialogue: readonly { text: string }[] };
      }) {
        connects++;
        await connecting;
        instructions.push(start.persona.effectiveLiveInstructions);
        histories.push(
          (start.contextSnapshot?.dialogue ?? []).map(({ text }) => text).toReversed(),
        );
        return { answerSdp: "v=0\r\nanswer", providerSessionId: `live_${++leg}` };
      },
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall: () => lastWords,
      setMemoryObserver: (next?: MemoryObserver) => void (observer = next),
      closeAll() {},
    },
    episodeRefiner: {
      model: { instanceId: "brain", model: "test", options: [] },
      brain: {
        async createEphemeral(childId: string) {
          let asked = "";
          await opening;
          const judges = childId.startsWith("told-");
          const verdict = () => {
            const [, answer = ""] = asked.split("\nAnswer: ");
            return { missing: "", told: heard.some((part) => answer.includes(part)) };
          };
          return {
            async events() {
              return (async function* () {
                const text = JSON.stringify(judges ? verdict() : await reply(asked));
                yield { kind: "assistant-text", text };
                yield { kind: "completed" };
              })();
            },
            async dispatch({ text }: { text: string }) {
              asked = text;
              (judges ? judged : requests).push(text);
              return { kind: "accepted" };
            },
          } as unknown as OperatorContract;
        },
        async discard() {},
      },
    },
  });
  const connect = async (mode: "start" | "resume" = "start", sessionId = SESSION) => {
    const socket = await openSocket(runtime.port!, {
      type: mode,
      ...(mode === "resume" && { afterSequence: 0 }),
      sessionId,
      provider: "openai",
      owner: "desktop",
    });
    // The calls come before the replay, which ends when the session is ready.
    await until(() =>
      socket.messages.some(
        ({ event }) =>
          (event as EventEnvelope | undefined)?.type === "SessionReady" &&
          (event as EventEnvelope).connectionEpoch === socket.epoch,
      ),
    );
    const call = async (method: "POST" | "DELETE", extra: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          connectionEpoch: socket.epoch,
          ...(method === "POST" && { sdp: "v=0\r\n" }),
          ...extra,
        }),
      });
      if (!response.ok) throw new Error(await response.text());
      return response;
    };
    const cards = () =>
      socket.messages.flatMap((message) =>
        message.type === "session.call" ? [message.call as SessionCall] : [],
      );
    return { ...socket, call, cards, card: () => cards().at(-1) };
  };
  let spokenAt = 0;
  return {
    ledger,
    runtime,
    connect,
    instructions,
    histories,
    requests,
    /** The requests that asked whether she told one answer. */
    judged,
    /** She told the answers that hold any of these words, and no other. */
    told: (...parts: string[]) => (heard = parts),
    spoke,
    settleTurns: () =>
      observer!.turnsSettled({ voiceSessionId: SESSION, providerSessionId: `live_${leg}` }),
    exclude: (sessionId: string) => excluded.add(sessionId),
    lastWordsAfter: (settled: Promise<void>) => (lastWords = settled),
    /** The calls that start from now on take until then to connect. */
    connectsAfter: (ready: Promise<void> | undefined) => (connecting = ready),
    connects: () => connects,
    replyWith: (next: (request: string) => Promise<unknown>) => (reply = next),
    /** The Brain takes until then to open the thread for a recap. */
    opensAfter: (ready: Promise<void>) => (opening = ready),
    say(
      role: "user" | "assistant",
      text: string,
      sessionId = SESSION,
      sources: Sources = [],
      extra: Partial<Parameters<typeof runtime.recordVoiceTurn>[0]> = {},
    ) {
      const turn = { providerSessionId: `live_${leg}`, role, startMs: (spokenAt += 100) };
      runtime.recordVoiceTurn({
        ...turn,
        voiceSessionId: sessionId,
        text,
        sources,
        ...extra,
      });
      return turn;
    },
  };
}
type Daemon = Awaited<ReturnType<typeof daemon>>;

/** Work the owner typed, as opposed to asked for aloud. */
const typedTask = (ledger: Ledger, epoch: number, title: string) =>
  ledger.appendEvent(SESSION, epoch, {
    eventId: crypto.randomUUID(),
    source: "operator",
    ingestionPolicy: "eligible",
    type: "TaskAccepted",
    taskId: `task-${title}`,
    payload: { title },
  });

const completeTask = ({ ledger }: Daemon, epoch: number, title: string, summary: string) => {
  typedTask(ledger, epoch, title);
  ledger.appendEvent(SESSION, epoch, {
    eventId: crypto.randomUUID(),
    source: "operator",
    ingestionPolicy: "eligible",
    type: "TaskCompleted",
    taskId: `task-${title}`,
    payload: { summary },
  });
  recordTaskSources(ledger.database, SESSION, `task-${title}`, []);
};

const failTask = (ledger: Ledger, epoch: number, title: string) =>
  ledger.appendEvent(SESSION, epoch, {
    eventId: crypto.randomUUID(),
    source: "operator",
    ingestionPolicy: "eligible",
    type: "TaskFailed",
    taskId: `task-${title}`,
    payload: { code: "failed", message: "It did not work.", retryable: false },
  });

/** A written answer that the voice was given on this leg. */
const giveAnswer = (
  ledger: Ledger,
  epoch: number,
  leg: string,
  text = "The nine o'clock ferry.",
) => {
  const taskId = `asked-on-${leg}: ${text}`;
  const base = { source: "operator", ingestionPolicy: "eligible", taskId } as const;
  const eventIds = [`${taskId}:answer`, `${taskId}:end`] as const;
  ledger.appendEvent(SESSION, epoch, {
    ...base,
    eventId: eventIds[0],
    type: "AssistantTurnFinal",
    payload: { turnId: taskId, text },
  });
  const { sequence } = ledger.appendEvent(SESSION, epoch, {
    ...base,
    eventId: eventIds[1],
    type: "TaskCompleted",
    payload: { summary: text },
  });
  // Only the handover matters here, not the command that asked for the work.
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database
    .query(`
      INSERT INTO delegations VALUES (?1, ?2, ?1, ?1, ?3, ?1, 'sent', ?4, NULL, ?5, ?5)
    `)
    .run(taskId, SESSION, leg, sequence, new Date().toISOString());
  ledger.database
    .query(`
      INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch, instruction,
        state, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, ?1, 'completed', ?4, ?4)
    `)
    .run(taskId, SESSION, epoch, new Date().toISOString());
  ledger.database.exec("PRAGMA foreign_keys = ON");
  noteWork(ledger.database, { kind: "task", id: taskId, sessionId: SESSION });
  return { eventIds: [...eventIds] };
};

const talk = (host: Daemon) => {
  host.say("user", "Which ferry should I take to Port Ellen?");
  host.say("assistant", "The nine o'clock one leaves you the afternoon.");
};
const PRICE = "The crossing costs forty pounds.";
/** As after a brief that could not be written: only the owner can ask for it again. */
const nothingOwed = ({ database }: Ledger) =>
  database.exec("UPDATE call_records SET brief_due = 0");
const stop = async (host: Daemon) => {
  await host.runtime.close();
  host.ledger.close();
};

describe("call cards", () => {
  test("a call goes from live to its brief, which comes from the same request as the recap", async () => {
    const host = await daemon();
    const gate = Promise.withResolvers<void>();
    host.replyWith(async () => {
      await gate.promise;
      return written();
    });
    try {
      const owner = await host.connect();
      expect(owner.cards()).toEqual([]);
      await owner.call("POST");
      await until(() => owner.card());
      expect(owner.card()).toMatchObject({ legs: ["live_1"], endedAt: null });
      talk(host);

      // A client that connects during the call learns about it before the replay.
      const later = await host.connect("resume");
      const kinds = later.messages.map((message) => message.type);
      expect(kinds.indexOf("session.call")).toBeLessThan(kinds.indexOf("event"));
      expect(later.card()?.endedAt).toBeNull();

      await later.call("DELETE");
      await until(() => later.card()?.brief.state === "writing");
      expect(later.card()!.endedAt).not.toBeNull();
      gate.resolve();
      await until(() => later.card()?.brief.state === "ready");
      expect(later.card()!.brief).toEqual({ state: "ready", text: BRIEF });
      expect(later.cards().every((card) => card.brief.state !== "missing" || !card.endedAt)).toBe(
        true,
      );

      expect(host.requests).toHaveLength(1);
      expect(host.runtime.callEpisodes.listRecent()[0]!.summary).toBe(RECAP);
    } finally {
      await stop(host);
    }
  });

  for (const spoken of [true, false]) {
    test(`usage stays partial until last words settle (spoken: ${spoken})`, async () => {
      const host = await daemon();
      const settled = Promise.withResolvers<void>();
      host.lastWordsAfter(settled.promise);
      const desktopAttemptId = crypto.randomUUID();
      try {
        const owner = await host.connect();
        await owner.call("POST", { desktopAttemptId });
        if (spoken) talk(host);
        host.ledger.usage.upsertVoiceUsage({
          voiceSessionId: SESSION,
          providerSessionId: "live_1",
          activeSeconds: 30,
        });
        const response = await owner.call("DELETE", { desktopAttemptId });
        expect(await response.json()).toMatchObject({ rollup: { costBasis: { missing: 1 } } });
        settled.resolve();
        const usage = `http://127.0.0.1:${host.runtime.port}/v1/sessions/${SESSION}/usage?callId=${desktopAttemptId}`;
        await until(async () => {
          const result = await fetch(usage);
          const rollup = callUsageRollupSchema.parse(await result.json());
          return rollup.costBasis?.missing === 0;
        }, "final call cost");
        expect(host.requests.length > 0).toBe(spoken);
      } finally {
        settled.resolve();
        await stop(host);
      }
    });
  }

  test("a call is open for memory until its last words are settled", async () => {
    const host = await daemon();
    const settled = Promise.withResolvers<void>();
    host.lastWordsAfter(settled.promise);
    const open = () => host.runtime.openCall(SESSION);
    try {
      const owner = await host.connect();
      expect(open()).toBeUndefined();
      await owner.call("POST");
      expect(open()).toEqual({ providerSessionId: "live_1", isSettled: true });
      talk(host);
      const heard = host.spoke.length;
      host.settleTurns();
      expect(host.spoke.slice(heard)).toEqual(["open"]);
      await owner.call("DELETE");
      expect(open()).toEqual({ providerSessionId: "live_1", isSettled: false });
      expect(host.spoke).not.toContain("closed");
      settled.resolve();
      await until(() => host.spoke.includes("closed"));
      expect(open()).toBeUndefined();
    } finally {
      await stop(host);
    }
  });

  test("the last words of two calls in a row are both waited for", async () => {
    using timers = stoppedClock();
    const host = await daemon();
    const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const open = () => host.runtime.openCall(SESSION)?.isSettled;
    try {
      const owner = await host.connect();
      host.lastWordsAfter(first.promise);
      await owner.call("POST");
      await owner.call("DELETE");
      host.lastWordsAfter(second.promise);
      // The second call does not wait for the first one's words for long.
      const next = owner.call("POST");
      await timers.pass(1_000);
      await timers.through(next);
      await owner.call("DELETE");

      const heard = host.spoke.length;
      second.resolve();
      await timers.until(() => host.spoke.length > heard);
      expect(open()).toBe(false);
      first.resolve();
      await timers.until(() => host.spoke.length > heard + 1);
      expect(open()).toBeUndefined();
      expect(host.spoke.slice(heard)).toEqual(["open", "closed"]);
    } finally {
      await stop(host);
    }
  });

  test("last words that settle during the next call go into the brief of their own", async () => {
    using timers = stoppedClock();
    const host = await daemon();
    const first = Promise.withResolvers<void>();
    try {
      const owner = await host.connect();
      host.lastWordsAfter(first.promise);
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      const next = owner.call("POST");
      await timers.pass(1_000);
      await timers.through(next);
      host.say("user", "And where do I sleep?");
      host.say("assistant", "By the harbour.");
      host.runtime.recordVoiceTurn({
        voiceSessionId: SESSION,
        providerSessionId: "live_1",
        role: "user",
        text: "Then book the ferry.",
        startMs: 10_000,
        sources: [],
      });
      first.resolve();
      const ready = () => owner.cards().filter(({ brief }) => brief.state === "ready");
      await timers.until(() => ready().length === 1);
      host.lastWordsAfter(Promise.resolve());
      await owner.call("DELETE");
      await timers.until(() => new Set(ready().map(({ callId }) => callId)).size === 2);
      const [ferry, harbour] = host.requests;
      expect(host.requests).toHaveLength(2);
      expect(ferry).toContain("Then book the ferry.");
      expect(ferry).not.toContain("harbour");
      expect(harbour).toContain("By the harbour.");
      expect(harbour).not.toContain("Then book the ferry.");
    } finally {
      first.resolve();
      await stop(host);
    }
  });

  test("nothing about a card reaches the session's events or her next call", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      const sequence = host.ledger.sessionEventSequence(SESSION);
      await until(() => owner.card()?.brief.state === "ready");

      // Prompts, tails, snapshots, memory capture and the unread count all read these events.
      expect(host.ledger.sessionEventSequence(SESSION)).toBe(sequence);
      const { events } = host.ledger.replay(SESSION, 0);
      expect(JSON.stringify(events)).not.toContain(BRIEF);
      expect(events.some((event) => event.type.includes("Call"))).toBe(false);

      await owner.call("POST");
      expect(host.instructions).toHaveLength(2);
      expect(host.instructions[1]).not.toContain(BRIEF);
      const other = await host.connect("start", "sess-other");
      await other.call("POST");
      expect(host.instructions[2]).toContain(RECAP);
      expect(host.instructions[2]).not.toContain(BRIEF);
    } finally {
      await stop(host);
    }
  });

  test("the owner's brief is written from the whole call, and her recap from what may be read later", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      host.say("user", "And what does the camera show?");
      host.say("assistant", "A marzipan submarine.", SESSION, "kept-out");
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");

      expect(owner.card()!.brief).toEqual({ state: "ready", text: BRIEF });
      const [recap, brief] = host.requests.toSorted(
        (a, b) => Number(a.includes("marzipan")) - Number(b.includes("marzipan")),
      );
      expect(host.requests).toHaveLength(2);
      expect(recap).toContain("(This reply is not shown here.)");
      expect(recap).not.toContain("marzipan");
      expect(brief).toContain("A marzipan submarine.");
      expect(host.runtime.callEpisodes.listRecent()[0]!.summary).toBe(
        `${RECAP} Part of this call is not shown here.`,
      );
    } finally {
      await stop(host);
    }
  });

  test("a yes to something private is no yes to what she had asked before, in the brief and the recap", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      host.say("assistant", "Shall I cancel the ferry?");
      // She said it before this turn, which no model is shown.
      const hiddenBefore = host.say("user", "Zoom in.", SESSION, [], { visual: true });
      host.say("user", "Yes, do that.", SESSION, [], { afterHiddenQuestion: true, hiddenBefore });
      host.say("user", "And what does the camera show?");
      host.say("assistant", "A marzipan submarine.", SESSION, "kept-out");
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");

      expect(host.requests).toHaveLength(2);
      for (const request of host.requests)
        expect(request).toContain(
          `Shall I cancel the ferry?\nKate: ${SAID_IN_PRIVATE}\nBex: Yes, do that.\nBex: And what`,
        );
    } finally {
      await stop(host);
    }
  });

  test.each([
    ["with a reply that is kept out", "kept-out"],
    ["without one", []],
  ] as const)("only the owner's brief has the title of kept-out work, %s", async (_, sources) => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      for (const [title, summary] of [
        ["Open the shed", "The code is marzipan-4711."],
        ["Find the ferry", "It leaves from the north pier."],
      ] as const)
        completeTask(host, owner.epoch, title, summary);
      recordTaskSources(host.ledger.database, SESSION, "task-Open the shed", "kept-out");
      host.say("assistant", "A marzipan submarine.", SESSION, sources);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");

      // The brief is written apart from her recap, which other sessions read.
      expect(host.requests).toHaveLength(2);
      const titled = host.requests.filter((request) => request.includes("Open the shed"));
      expect(titled).toEqual([expect.stringContaining("- [completed] Open the shed\n")]);
      expect(titled[0]).toContain("submarine");
      const recap = host.requests.find((request) => !titled.includes(request));
      expect(recap).toContain("- [completed] task\n");
      expect(recap!.includes("submarine")).toBe(sources !== "kept-out");
      for (const request of host.requests) {
        expect(request).not.toContain("marzipan-4711");
        expect(request).toContain(
          "- [completed] Find the ferry\n  Result: It leaves from the north pier.",
        );
      }
    } finally {
      await stop(host);
    }
  });

  test.each(["at the hang-up", "when a failed brief is retried"])(
    "a conversation that is withheld during the first attempt is not sent a second time, %s",
    async (when) => {
      const host = await daemon();
      const isRetried = when !== "at the hang-up";
      const withhold = async () => {
        host.exclude(SESSION);
        throw new Error("too long");
      };
      host.replyWith(isRetried ? async () => Promise.reject(new Error("offline")) : withhold);
      try {
        const owner = await host.connect();
        await owner.call("POST");
        talk(host);
        completeTask(host, owner.epoch, "Find the ferry", "It leaves from the north pier.");
        await owner.call("DELETE");
        if (isRetried) {
          await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
          // With the results and without them.
          expect(host.requests).toHaveLength(2);
          host.requests.length = 0;
          host.replyWith(withhold);
          const { callId } = owner.card()!;
          owner.send({ type: "session.call.brief", sessionId: SESSION, callId });
        }
        await until(() => host.requests.length > 0);
        await host.runtime.close();
        expect(host.requests).toHaveLength(1);
        expect(host.requests[0]).toContain("north pier");
      } finally {
        await stop(host);
      }
    },
  );

  test("a partial call whose brief fails shows it as missing, never the partial recap", async () => {
    const host = await daemon();
    // Only the request for the owner's brief, which has the whole call, fails.
    host.replyWith(async (request) => {
      if (request.includes("marzipan")) throw new Error("offline");
      return { summary: RECAP, ownerBrief: "Written from part of the call." };
    });
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      host.say("assistant", "A marzipan submarine.", SESSION, "kept-out");
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
      expect(host.runtime.callEpisodes.listRecent()[0]!.summary).toContain(RECAP);

      host.replyWith(async () => ({ summary: RECAP, ownerBrief: BRIEF }));
      owner.send({ type: "session.call.brief", sessionId: SESSION, callId: owner.card()!.callId });
      await until(() => owner.card()?.brief.state === "ready");
      expect(owner.card()!.brief).toEqual({ state: "ready", text: BRIEF });
      expect(host.requests.at(-1)).toContain("marzipan");
    } finally {
      await stop(host);
    }
  });

  test("a failed brief can be retried, and a retry never changes her recap", async () => {
    const host = await daemon();
    host.replyWith(async () => ({ summary: RECAP, ownerBrief: "" }));
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
      expect(host.runtime.callEpisodes.listRecent()[0]!.summary).toBe(RECAP);
      const { callId } = owner.card()!;
      const retry = (sessionId = SESSION) =>
        owner.send({ type: "session.call.brief", sessionId, callId });

      // The Brain fails outright, and the card offers it again.
      host.replyWith(async () => Promise.reject(new Error("offline")));
      const before = owner.cards().length;
      retry();
      await until(() => owner.cards().length >= before + 2);
      expect(owner.cards()[before]!.brief.state).toBe("writing");
      expect(owner.card()!.brief.state).toBe("missing");

      host.replyWith(async () => ({ summary: "Another recap", ownerBrief: BRIEF }));
      retry();
      await until(() => owner.card()?.brief.state === "ready");
      expect(host.runtime.callEpisodes.listRecent()[0]!.summary).toBe(RECAP);
      expect(host.requests.at(-1)).toContain("Which ferry should I take");

      // A finished brief is never written twice, and only this session's calls can be asked about.
      const asked = host.requests.length;
      retry();
      retry("sess-other");
      await until(() => owner.messages.some((message) => message.type === "error"));
      expect(host.requests).toHaveLength(asked);
    } finally {
      await stop(host);
    }
  });

  test("every job of a long call reaches its brief with how it ended", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      typedTask(host.ledger, owner.epoch, "Asked before the call");
      await Bun.sleep(5);
      await owner.call("POST");
      talk(host);
      const jobs = Array.from({ length: 12 }, (_, index) => `Job number ${index + 1}.`);
      for (const job of jobs) typedTask(host.ledger, owner.epoch, job);
      failTask(host.ledger, owner.epoch, jobs[1]!);
      failTask(host.ledger, owner.epoch, "Asked before the call");
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");

      const [request] = host.requests;
      for (const job of jobs)
        expect(request).toContain(`- [${job === jobs[1] ? "failed" : "accepted"}] ${job}`);
      expect(request).toContain("- [failed] Asked before the call");
    } finally {
      await stop(host);
    }
  });

  test("a recap without words still leaves the owner a brief, at once and on a retry", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      host.replyWith(async () => ({ summary: null, ownerBrief: BRIEF }));
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");
      expect(owner.card()!.brief).toEqual({ state: "ready", text: BRIEF });
      const [baseline] = host.runtime.callEpisodes.listRecent();
      expect(baseline!.source).toBe("deterministic");

      host.replyWith(async () => ({ summary: RECAP }));
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(
        () =>
          owner.card()?.legs[0] === "live_2" &&
          owner.card()!.endedAt &&
          owner.card()!.brief.state === "missing",
      );
      host.replyWith(async () => ({ summary: "word ".repeat(200), ownerBrief: BRIEF }));
      owner.send({ type: "session.call.brief", sessionId: SESSION, callId: owner.card()!.callId });
      await until(() => owner.card()?.brief.state === "ready");
      expect(owner.card()!.brief).toEqual({ state: "ready", text: BRIEF });
    } finally {
      await stop(host);
    }
  });

  test("only an answer she told moves into the card, together with the brief", async () => {
    const ledger = new Ledger(":memory:");
    const host = await daemon(ledger);
    const gate = Promise.withResolvers<void>();
    host.told("nine o'clock");
    host.replyWith(async () => {
      await gate.promise;
      return written();
    });
    let next: Daemon | undefined;
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      const told = giveAnswer(ledger, owner.epoch, "live_1");
      giveAnswer(ledger, owner.epoch, "live_1", PRICE);
      const events = ledger.sessionEventSequence(SESSION);
      await owner.call("DELETE");
      await until(() => host.judged.length === 2);
      gate.resolve();
      await until(() => owner.card()?.brief.state === "ready");

      // Until then the chat has both, and the one she never told stays where it was.
      const [ready, ...before] = owner.cards().toReversed();
      expect(before.filter((card) => toldOn(card))).toEqual([]);
      expect(toldOn(ready!)).toEqual([told]);
      expect(ledger.sessionEventSequence(SESSION)).toBe(events);
      // Each is judged by what was said, and the brief knows of no answer but as a job.
      for (const [index, answer] of ["The nine o'clock ferry.", PRICE].entries()) {
        expect(host.judged[index]).toContain(
          "Kate: The nine o'clock one leaves you the afternoon.",
        );
        expect(host.judged[index]).toContain(`\nAnswer: ${answer}\n`);
      }
      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]).not.toContain("Answer:");

      const elsewhere = await host.connect("resume");
      expect(elsewhere.card()).toEqual(ready!);
      await host.runtime.close();
      next = await daemon(ledger);
      expect((await next.connect("resume")).card()).toEqual(ready!);
    } finally {
      await host.runtime.close();
      await next?.runtime.close();
      ledger.close();
    }
  });

  test("an answer she told moves on the owner's other devices too, also on one that was away", async () => {
    const host = await daemon();
    const gate = Promise.withResolvers<void>();
    host.told("nine o'clock");
    host.replyWith(async () => {
      await gate.promise;
      return written();
    });
    const read = async (path: string) =>
      (await fetch(`http://127.0.0.1:${host.runtime.port}/v1/conversation${path}`)).json();
    try {
      const owner = await host.connect();
      const other = await host.connect("start", "sess-other");
      await owner.call("POST");
      talk(host);
      const told = giveAnswer(host.ledger, owner.epoch, "live_1");
      giveAnswer(host.ledger, owner.epoch, "live_1", PRICE);
      await owner.call("DELETE");
      await until(() => host.judged.length === 2);
      const { through, calls } = conversationPageSchema.parse(await read(""));
      expect(calls.map(({ call }) => toldOn(call))).toEqual([undefined]);

      gate.resolve();
      const heard = () =>
        other.messages.findLast(({ type }) => type === "conversation.call") as
          | { call: SessionCall }
          | undefined;
      await until(() => heard()?.call.brief.state === "ready");
      expect(toldOn(heard()!.call)).toEqual([told]);
      const updates = await read(`/updates?after=${encodeURIComponent(through)}`);
      expect(conversationUpdatesSchema.parse(updates)).toMatchObject({
        state: "current",
        calls: [{ sessionId: SESSION, call: heard()!.call }],
      });
    } finally {
      await stop(host);
    }
  });

  test.each(["at the hang-up", "when a failed brief is retried"])(
    "after a camera look, what she told moves into the card and the rest stays in the chat, %s",
    async (when) => {
      const isRetried = when !== "at the hang-up";
      const host = await daemon();
      host.told("nine o'clock");
      if (isRetried) host.replyWith(async () => Promise.reject(new Error("offline")));
      try {
        const owner = await host.connect();
        await owner.call("POST");
        host.say("user", "What does the camera show, and which ferry should I take?");
        const [told, unsaid] = ["The nine o'clock ferry.", PRICE].map((text) => {
          const answer = giveAnswer(host.ledger, owner.epoch, "live_1", text);
          const [reply] = answer.eventIds;
          const { taskId } = host.ledger
            .replay(SESSION, 0)
            .events.find(({ eventId }) => eventId === reply)!;
          recordTaskSources(host.ledger.database, SESSION, taskId!, "kept-out");
          return answer;
        });
        const spoken = "A marzipan submarine. And take the nine o'clock one.";
        host.say("assistant", spoken, SESSION, "kept-out");
        await owner.call("DELETE");
        if (isRetried) {
          await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
          expect(toldOn(owner.card()!)).toBeUndefined();
          host.judged.length = 0;
          host.replyWith(written);
          const { callId } = owner.card()!;
          owner.send({ type: "session.call.brief", sessionId: SESSION, callId });
        }
        await until(() => owner.card()?.brief.state === "ready");
        expect(toldOn(owner.card()!)).toEqual([told!]);

        // Only the owner sees the verdict, so it rests on the words that her recap must not have.
        expect(host.judged).toHaveLength(2);
        for (const request of host.judged) expect(request).toContain(`Kate: ${spoken}`);
        const recap = host.requests.find((request) => !request.includes("marzipan"))!;
        expect(recap).toContain("(This reply is not shown here.)");
        expect(recap).not.toContain(PRICE);

        const elsewhere = await host.connect("resume");
        expect(elsewhere.card()).toEqual(owner.card()!);
        const chat = elsewhere.messages.flatMap(({ event }) => {
          const { eventId, type, payload } = (event ?? {}) as EventEnvelope;
          return type === "AssistantTurnFinal" && eventId === unsaid!.eventIds[0]
            ? [payload.text]
            : [];
        });
        expect(chat).toEqual([PRICE]);
      } finally {
        await stop(host);
      }
    },
  );

  test.each(
    ["at the hang-up", "on a retry"].flatMap((when) => [
      { when, she: "told every result", told: ["nine o'clock", PRICE], late: false, lacks: false },
      { when, she: "left one out", told: ["nine o'clock"], late: false, lacks: true },
      { when, she: "never got one", told: ["nine o'clock", PRICE], late: true, lacks: true },
    ]),
  )("a brief from the titles, if she $she, says it may lack details: $lacks, $when", async (at) => {
    const host = await daemon();
    host.told(...at.told);
    let isOffline = at.when === "on a retry";
    host.replyWith(async (request) => {
      // The attempt with the results comes to nothing.
      if (isOffline || request.includes("Result:")) throw new Error("too long");
      return await written();
    });
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      // A job without a result has nothing that could be missing.
      failTask(host.ledger, owner.epoch, "Book a table");
      for (const text of ["The nine o'clock ferry.", PRICE])
        giveAnswer(host.ledger, owner.epoch, "live_1", text);
      if (at.late) completeTask(host, owner.epoch, "Find a cabin", "Cabin four is free.");
      await owner.call("DELETE");
      if (isOffline) {
        await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
        isOffline = false;
        const { callId } = owner.card()!;
        owner.send({ type: "session.call.brief", sessionId: SESSION, callId });
      }
      await until(() => owner.card()?.brief.state === "ready");
      const note =
        " Details may be missing here, because this was written without the results of the tasks.";
      expect(owner.card()!.brief).toMatchObject({ text: at.lacks ? BRIEF + note : BRIEF });
    } finally {
      await stop(host);
    }
  });

  test("a verdict stands when the brief is asked for again, and none hides nothing", async () => {
    const host = await daemon();
    host.replyWith(async () => Promise.reject(new Error("offline")));
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      const answers = [
        giveAnswer(host.ledger, owner.epoch, "live_1"),
        giveAnswer(host.ledger, owner.epoch, "live_1", PRICE),
      ];
      host.told("nine o'clock", PRICE);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
      expect(toldOn(owner.card()!)).toBeUndefined();

      const retry = async (state: SessionCall["brief"]["state"]) => {
        const before = owner.cards().length;
        const { callId } = owner.card()!;
        owner.send({ type: "session.call.brief", sessionId: SESSION, callId });
        await until(
          () => owner.cards().length >= before + 2 && owner.card()!.brief.state === state,
        );
      };
      // Verdicts without a brief leave the card as it is.
      host.replyWith(async () => ({ summary: RECAP, ownerBrief: "" }));
      await retry("missing");
      expect(toldOn(owner.card()!)).toBeUndefined();
      host.told("nine o'clock");
      host.replyWith(written);
      await retry("ready");
      expect(toldOn(owner.card()!)).toEqual([answers[0]!]);

      const calls = new CallRecords(host.ledger.database);
      const { callId } = owner.card()!;
      const ids = calls.given(SESSION, ["live_1"]).map(({ id }) => id);
      const all = (is: boolean) => Object.fromEntries(ids.map((id) => [id, is]));
      for (const is of [true, false]) {
        calls.saveBrief(SESSION, callId, BRIEF, all(is));
        expect((await host.connect("resume")).card()).toEqual(owner.card()!);
      }
    } finally {
      await stop(host);
    }
  });

  test("an answer that must stay out of the recap is not judged and stays in the chat", async () => {
    const host = await daemon();
    host.told("heron", "nine o'clock");
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      giveAnswer(host.ledger, owner.epoch, "live_1", "The code word is heron.");
      host.ledger.database.exec(
        `UPDATE session_events SET envelope_json = json_set(envelope_json, '$.ingestionPolicy', 'exclude')
         WHERE event_type = 'TaskCompleted'`,
      );
      const told = giveAnswer(host.ledger, owner.epoch, "live_1");
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");
      expect(host.judged).toHaveLength(1);
      expect([...host.requests, ...host.judged].join()).not.toContain("heron");
      expect(toldOn(owner.card()!)).toEqual([told]);
    } finally {
      await stop(host);
    }
  });

  test("a call that recovers keeps what she told, and can still tell the rest", async () => {
    const host = await daemon();
    const desktopAttemptId = crypto.randomUUID();
    host.told("nine o'clock");
    try {
      const owner = await host.connect();
      await owner.call("POST", { desktopAttemptId });
      talk(host);
      const answers = [
        giveAnswer(host.ledger, owner.epoch, "live_1"),
        giveAnswer(host.ledger, owner.epoch, "live_1", PRICE),
      ];
      await owner.call("DELETE", { desktopAttemptId });
      await until(() => owner.card()?.brief.state === "ready");

      await owner.call("POST", { desktopAttemptId });
      await until(() => owner.card()?.endedAt === null);
      expect(toldOn(owner.card()!)).toEqual([answers[0]!]);
      host.say("user", "And what does it cost?");
      host.say("assistant", "Forty pounds.");
      host.told(PRICE);
      await owner.call("DELETE", { desktopAttemptId });
      await until(() => owner.card()?.brief.state === "ready");
      expect(owner.card()!.legs).toEqual(["live_1", "live_2"]);
      expect(toldOn(owner.card()!)).toEqual(answers);
    } finally {
      await stop(host);
    }
  });

  test.each(["at the hang-up", "on a retry"])(
    "a brief from the titles goes by what the card has as told, also from before a reconnect, %s",
    async (when) => {
      const host = await daemon();
      const desktopAttemptId = crypto.randomUUID();
      host.told("nine o'clock");
      let isOffline = false;
      host.replyWith(async (request) => {
        if (isOffline || request.includes("Result:")) throw new Error("too long");
        return await written();
      });
      try {
        const owner = await host.connect();
        await owner.call("POST", { desktopAttemptId });
        talk(host);
        const answer = giveAnswer(host.ledger, owner.epoch, "live_1");
        await owner.call("DELETE", { desktopAttemptId });
        await until(() => owner.card()?.brief.state === "ready");

        await owner.call("POST", { desktopAttemptId });
        await until(() => owner.card()?.endedAt === null);
        // The judge now finds otherwise, and the first verdict stands.
        host.told();
        isOffline = when === "on a retry";
        await owner.call("DELETE", { desktopAttemptId });
        if (isOffline) {
          await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
          isOffline = false;
          const { callId } = owner.card()!;
          owner.send({ type: "session.call.brief", sessionId: SESSION, callId });
        }
        await until(() => owner.card()?.brief.state === "ready" && owner.card()!.endedAt);
        const { brief } = owner.card()!;
        expect(toldOn(owner.card()!)).toEqual([answer]);
        expect(brief).toEqual({ state: "ready", text: BRIEF });
      } finally {
        await stop(host);
      }
    },
  );

  test("a reconnect stays inside one call, and only a call that never returns ends", async () => {
    const host = await daemon();
    host.told("nine o'clock");
    const desktopAttemptId = crypto.randomUUID();
    try {
      const owner = await host.connect();
      await owner.call("POST", { desktopAttemptId });
      talk(host);
      const answers = [giveAnswer(host.ledger, owner.epoch, "live_1")];
      await owner.call("DELETE", { desktopAttemptId, reason: "media-recovery" });
      expect(owner.cards().every((card) => card.endedAt === null)).toBe(true);
      expect((await host.connect("resume")).card()?.endedAt).toBeNull();

      const back = await host.connect("resume");
      await back.call("POST", { desktopAttemptId });
      host.say("user", "Book the ferry then.");
      host.say("assistant", "Booked for nine.");
      await until(() => back.card()?.legs.length === 2);
      answers.push(giveAnswer(host.ledger, back.epoch, "live_2"));
      await back.call("DELETE", { desktopAttemptId });
      await until(() => back.card()?.brief.state === "ready");
      expect(new Set(back.cards().map((card) => card.callId))).toEqual(new Set([desktopAttemptId]));
      expect(back.card()!.legs).toEqual(["live_1", "live_2"]);
      expect(toldOn(back.card()!)).toEqual(answers);
      expect(host.requests.at(-1)).toContain("Which ferry should I take");
      expect(host.requests.at(-1)).toContain("Booked for nine.");
    } finally {
      await stop(host);
    }
  });

  test("a call without words, and one kept out of memory, get a card without a brief", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      host.say("assistant", "Hello?");
      await owner.call("DELETE");
      await until(() => owner.card()?.endedAt && owner.card()!.brief.state !== "writing");
      expect(owner.card()!.brief).toEqual({ state: "none" });

      await owner.call("POST");
      talk(host);
      host.exclude(SESSION);
      await owner.call("DELETE");
      await until(() => owner.card()?.legs[0] === "live_2" && owner.card()!.endedAt);
      expect(owner.card()!.brief).toEqual({ state: "none" });
      const before = owner.cards().length;
      owner.send({ type: "session.call.brief", sessionId: SESSION, callId: owner.card()!.callId });
      await until(() => owner.cards().length > before);
      expect(host.requests).toEqual([]);
    } finally {
      await stop(host);
    }
  });

  test("a call kept out of memory stays out when a restarted daemon recovers it", async () => {
    const ledger = new Ledger(":memory:");
    const desktopAttemptId = crypto.randomUUID();
    const host = await daemon(ledger);
    const owner = await host.connect();
    await owner.call("POST", { desktopAttemptId });
    talk(host);
    keepCallsOut(ledger);
    await host.runtime.close();

    // The new daemon no longer knows what the old one excluded.
    const next = await daemon(ledger);
    try {
      const back = await next.connect("resume");
      await back.call("POST", { desktopAttemptId });
      next.say("user", "Book the ferry then.");
      next.say("assistant", "Booked for nine.");
      await back.call("DELETE", { desktopAttemptId });
      await until(() => back.card()?.legs.length === 2 && back.card()!.endedAt);
      expect(back.card()!.brief).toEqual({ state: "none" });
      expect(next.requests).toEqual([]);
      expect(next.runtime.callEpisodes.listRecent()).toEqual([]);
    } finally {
      await next.runtime.close();
      ledger.close();
    }
  });

  test("leaving memory keeps the briefs that were already written", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");
      host.exclude(SESSION);
      keepCallsOut(host.ledger);
      expect((await host.connect("resume")).card()!.brief).toEqual({ state: "ready", text: BRIEF });
    } finally {
      await stop(host);
    }
  });

  test("a late retry never replaces the brief of a call that recovered since", async () => {
    const ledger = new Ledger(":memory:");
    const desktopAttemptId = crypto.randomUUID();
    const host = await daemon(ledger);
    const owner = await host.connect();
    await owner.call("POST", { desktopAttemptId });
    talk(host);
    await host.runtime.close();
    nothingOwed(ledger);

    const next = await daemon(ledger);
    const late = Promise.withResolvers<void>();
    try {
      const back = await next.connect("resume");
      next.replyWith(async () => {
        await late.promise;
        return { summary: RECAP, ownerBrief: "Only the first half." };
      });
      back.send({ type: "session.call.brief", sessionId: SESSION, callId: desktopAttemptId });
      await until(() => next.requests.length === 1);

      next.replyWith(written);
      await back.call("POST", { desktopAttemptId });
      next.say("user", "Book the ferry then.");
      next.say("assistant", "Booked for nine.");
      await back.call("DELETE", { desktopAttemptId });
      await until(() => back.card()?.brief.state === "ready");
      const before = back.cards().length;
      late.resolve();
      await until(() => back.cards().length > before);
      expect(back.card()!.brief).toEqual({ state: "ready", text: BRIEF });
    } finally {
      await next.runtime.close();
      ledger.close();
    }
  });

  test("a brief waits for the last words, and not for what was typed after hanging up", async () => {
    const host = await daemon();
    const settled = Promise.withResolvers<void>();
    host.lastWordsAfter(settled.promise);
    try {
      const owner = await host.connect();
      await owner.call("POST");
      host.say("assistant", "Anything else?");
      await owner.call("DELETE");
      await until(() => owner.card()?.endedAt);
      // Nothing the owner said has arrived yet, and the card already says that a brief may come.
      expect(owner.card()!.brief).toEqual({ state: "writing" });
      await Bun.sleep(5);
      typedTask(host.ledger, owner.epoch, "After the call");
      host.say("user", "Book the ferry then.");
      settled.resolve();
      await until(() => owner.card()?.brief.state === "ready");
      expect(host.requests[0]).toContain("Book the ferry then.");
      expect(host.requests[0]).not.toContain("After the call");
    } finally {
      await stop(host);
    }
  });

  test("a brief covers the work of its own call, also across a restart", async () => {
    const ledger = new Ledger(":memory:");
    const desktopAttemptId = crypto.randomUUID();
    const host = await daemon(ledger);
    const owner = await host.connect();
    typedTask(ledger, owner.epoch, "Before the call");
    await Bun.sleep(5);
    await owner.call("POST", { desktopAttemptId });
    talk(host);
    typedTask(ledger, owner.epoch, "In the first half");
    await host.runtime.close();

    const next = await daemon(ledger);
    try {
      const back = await next.connect("resume");
      await back.call("POST", { desktopAttemptId });
      next.say("user", "Book the ferry then.");
      next.say("assistant", "Booked for nine.");
      typedTask(ledger, back.epoch, "In the second half");
      await back.call("DELETE", { desktopAttemptId });
      await until(() => back.card()?.brief.state === "ready");
      expect(next.requests).toHaveLength(1);
      expect(next.requests[0]).toContain("In the first half");
      expect(next.requests[0]).toContain("In the second half");
      expect(next.requests[0]).not.toContain("Before the call");
    } finally {
      await next.runtime.close();
      ledger.close();
    }
  });

  test.each(["stopped", "killed"])(
    "a call cut off by a daemon that was %s is over after the restart, and can still get its brief",
    async (how) => {
      const ledger = new Ledger(":memory:");
      const host = await daemon(ledger);
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await host.runtime.close();
      // A kill leaves no end behind.
      if (how === "killed") ledger.database.exec("UPDATE call_records SET ended_at = NULL");
      nothingOwed(ledger);

      const next = await daemon(ledger);
      try {
        const back = await next.connect("resume");
        expect(back.cards()).toHaveLength(1);
        const card = back.card()!;
        expect(card).toMatchObject({ legs: ["live_1"], brief: { state: "missing" } });
        expect(Date.parse(card.endedAt!)).toBeGreaterThanOrEqual(Date.parse(card.startedAt));
        back.send({ type: "session.call.brief", sessionId: SESSION, callId: card.callId });
        await until(() => back.card()?.brief.state === "ready");

        // The brief itself survives another restart.
        await next.runtime.close();
        const last = await daemon(ledger);
        expect((await last.connect("resume")).card()!.brief).toEqual({
          state: "ready",
          text: BRIEF,
        });
        await last.runtime.close();
      } finally {
        await next.runtime.close();
        ledger.close();
      }
    },
  );
});

const RECOVERY_MS = 60_000;
const TAPPED = "You asked about the ferry.";
/** Stops the daemon at some point of a call and starts another one on the same ledger. */
async function stopped(
  when:
    | "judging"
    | "writing"
    | "waiting for last words"
    | "still up"
    | "tapped"
    | "tapped later on",
) {
  const ledger = new Ledger(":memory:");
  const attempt = { desktopAttemptId: crypto.randomUUID() };
  const host = await daemon(ledger);
  const gate = Promise.withResolvers<void>();
  const owner = await host.connect();
  await owner.call("POST", attempt);
  talk(host);
  const price = giveAnswer(ledger, owner.epoch, "live_1", PRICE);
  host.say("assistant", "Forty pounds for the crossing.");
  if (when === "judging") host.opensAfter(gate.promise);
  if (when === "writing") host.replyWith(async () => (await gate.promise, written()));
  if (when === "waiting for last words") host.lastWordsAfter(gate.promise);
  if (when === "tapped later on") {
    // It ended, got its recap, and went on after all.
    await owner.call("DELETE", attempt);
    await until(() => owner.card()!.brief.state === "ready");
    await owner.call("POST", attempt);
    host.say("user", "And the hotel?");
    host.say("assistant", "Still open.");
  }
  if (when.startsWith("tapped")) {
    using timers = stoppedClock();
    await timers.through(owner.call("DELETE", { ...attempt, reason: "media-recovery" }));
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.until(() => owner.card()!.endedAt !== null);
    host.replyWith(async () => ({ summary: "Not hers yet.", ownerBrief: TAPPED }));
    owner.send({
      type: "session.call.brief",
      sessionId: SESSION,
      callId: attempt.desktopAttemptId,
    });
    await timers.until(() => owner.card()!.brief.state === "ready");
    expect(owner.card()!.brief).toEqual({ state: "ready", text: TAPPED });
  } else if (when !== "still up") await owner.call("DELETE", attempt);
  if (when === "writing") await until(() => host.requests.length === 1);
  {
    using timers = stoppedClock();
    const closed = host.runtime.close();
    if (when !== "waiting for last words") gate.resolve();
    await timers.over(closed);
  }
  const recaps = () =>
    ledger.database
      .query<{ summary: string }, []>("SELECT summary FROM call_episode_summaries")
      .all()
      .map(({ summary }) => summary);
  const start = async () => {
    const next = await daemon(ledger);
    next.told("forty");
    onTestFinished(() => next.runtime.close());
    return next;
  };
  return { ledger, attempt, price, recaps, start };
}

describe("a daemon that stopped before a brief was written", () => {
  test.each(["judging", "writing", "waiting for last words", "still up"] as const)(
    "has it written by the next one (%s)",
    async (when) => {
      const { price, recaps, start } = await stopped(when);
      using timers = stoppedClock();
      const next = await start();
      const owner = await next.connect("resume");
      expect(owner.card()!.brief).toEqual({ state: "writing" });
      expect(next.requests).toEqual([]);
      jest.advanceTimersByTime(RECOVERY_MS);
      await timers.until(() => owner.card()!.brief.state === "ready");
      expect(owner.card()!.brief).toEqual({ state: "ready", text: BRIEF });
      expect(toldOn(owner.card()!)).toEqual([price]);
      expect(next.requests).toHaveLength(1);
      expect(recaps()).toEqual([RECAP]);
    },
  );

  // The brief that the owner asks for while the call may still come back is only for the card.
  test.each(["tapped", "tapped later on"] as const)(
    "has her own recap written by the next one, although the card has a brief (%s)",
    async (when) => {
      const { ledger, recaps, start } = await stopped(when);
      const earlier = when === "tapped" ? [] : [RECAP];
      expect(recaps()).toEqual(earlier);
      using timers = stoppedClock();
      const next = await start();
      const late = "They left the hotel open for now.";
      next.replyWith(async () => ({ summary: late, ownerBrief: BRIEF }));
      const owner = await next.connect("resume");
      // Nothing is missing on the card, so it does not say that anything is written.
      expect(owner.card()!.brief).toEqual({ state: "ready", text: TAPPED });
      jest.advanceTimersByTime(RECOVERY_MS);
      await timers.until(() => recaps().includes(late));
      expect(recaps()).toEqual([...earlier, late]);
      expect(next.requests).toHaveLength(1);
      // So the call was finished, and a Reset of another session leaves its recap alone.
      await timers.until(() => new CallRecords(ledger.database).briefsDue().length === 0);
    },
  );

  test("has a recap that was tried once written by the start after it, also with a brief", async () => {
    const { ledger, recaps, start } = await stopped("tapped");
    for (const isLast of [false, true]) {
      using timers = stoppedClock();
      const next = await start();
      const gate = Promise.withResolvers<void>();
      if (!isLast) next.replyWith(async () => (await gate.promise, written()));
      jest.advanceTimersByTime(RECOVERY_MS);
      await timers.until(() => next.requests.length === 1);
      if (isLast) await timers.until(() => recaps().includes(RECAP));
      const closed = next.runtime.close();
      gate.resolve();
      await closed;
      expect(recaps().includes(RECAP)).toBe(isLast);
    }
    expect(new CallRecords(ledger.database).briefsDue()).toEqual([]);
  });

  test("tells the next call what was said, without waiting", async () => {
    const { recaps, start } = await stopped("still up");
    const next = await start();
    const owner = await next.connect("resume");
    await owner.call("POST", { desktopAttemptId: crypto.randomUUID() });
    expect(next.instructions[0]).toContain("Which ferry should I take to Port Ellen?");
    await until(() => owner.cards().some(({ brief }) => brief.state === "ready"));
    expect(recaps()).toEqual([RECAP]);
  });

  test("leaves a call alone that goes on", async () => {
    const { attempt, recaps, start } = await stopped("still up");
    using timers = stoppedClock();
    const next = await start();
    const owner = await next.connect("resume");
    await timers.through(owner.call("POST", attempt));
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.pass(5);
    expect(next.requests).toEqual([]);
    expect(recaps()).toEqual([]);
    next.say("user", "Book the ferry then.");
    next.say("assistant", "Booked for nine.");
    await timers.through(owner.call("DELETE", attempt));
    await timers.until(() => owner.card()!.brief.state === "ready");
    expect(next.requests).toHaveLength(1);
    expect(recaps()).toEqual([RECAP]);
  });

  test("has two starts try it at most, and only the owner's tap after that", async () => {
    const { start } = await stopped("still up");
    for (const isTried of [true, true, false]) {
      using timers = stoppedClock();
      const next = await start();
      const gate = Promise.withResolvers<void>();
      next.replyWith(async () => (await gate.promise, written()));
      const owner = await next.connect("resume");
      expect(owner.card()!.brief.state).toBe(isTried ? "writing" : "missing");
      jest.advanceTimersByTime(RECOVERY_MS);
      if (isTried) await timers.until(() => next.requests.length === 1);
      else await timers.pass(5);
      expect(next.requests).toHaveLength(isTried ? 1 : 0);
      const closed = next.runtime.close();
      gate.resolve();
      await closed;
    }
  });

  test("does not count a start that stopped before it tried", async () => {
    const { start } = await stopped("still up");
    for (let n = 0; n < 3; n++) await (await start()).runtime.close();
    expect((await (await start()).connect("resume")).card()!.brief.state).toBe("writing");
  });

  test("has a brief that failed tried again by no start", async () => {
    const { start } = await stopped("still up");
    {
      using timers = stoppedClock();
      const next = await start();
      next.replyWith(async () => "nothing of use");
      const owner = await next.connect("resume");
      jest.advanceTimersByTime(RECOVERY_MS);
      await timers.until(() => owner.card()!.brief.state === "missing");
      await next.runtime.close();
    }
    expect((await (await start()).connect("resume")).card()!.brief.state).toBe("missing");
  });

  test("has nothing written about a call that was kept out of memory", async () => {
    const { ledger, recaps, start } = await stopped("still up");
    keepCallsOut(ledger);
    using timers = stoppedClock();
    const next = await start();
    const owner = await next.connect("resume");
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.pass(5);
    expect(owner.card()!.brief).toEqual({ state: "none" });
    expect(next.requests).toEqual([]);
    expect(recaps()).toEqual([]);
  });

  test("writes only the card if her own recap was done, and keeps that recap", async () => {
    const { ledger, recaps, start } = await stopped("writing");
    const done = "They took the ferry at nine and argued about the hotel.";
    ledger.database.exec(`
      UPDATE call_episode_summaries
      SET source = 'synthesized', register_arc = 'upset', summary = '${done}'
    `);
    using timers = stoppedClock();
    const next = await start();
    const owner = await next.connect("resume");
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.until(() => owner.card()!.brief.state === "ready");
    expect(next.requests).toHaveLength(1);
    expect(recaps()).toEqual([done]);
  });

  test.each(["owner_memory", "untrusted_external"] as const)(
    "keeps what the saved recap says of the call (%s)",
    async (trust) => {
      const { ledger, recaps, start } = await stopped("writing");
      const saved = () =>
        ledger.database
          .query(`
            SELECT e.episode_id, e.register_arc, p.trust, p.kind
            FROM call_episode_summaries e JOIN context_pointers p ON p.ref_id = e.episode_id
          `)
          .all();
      ledger.database.exec("UPDATE call_episode_summaries SET register_arc = 'upset'");
      ledger.database.query("UPDATE context_pointers SET trust = ?").run(trust);
      const before = saved();
      expect(before).toEqual([expect.objectContaining({ register_arc: "upset", trust })]);
      using timers = stoppedClock();
      const next = await start();
      const owner = await next.connect("resume");
      jest.advanceTimersByTime(RECOVERY_MS);
      await timers.until(() => owner.card()!.brief.state === "ready");
      expect(recaps()).toEqual([RECAP]);
      expect(saved()).toEqual(before);
    },
  );

  test("is not said to write anything after a Reset during the wait", async () => {
    const { ledger, attempt, recaps, start } = await stopped("still up");
    using timers = stoppedClock();
    const next = await start();
    const owner = await next.connect("resume");
    expect(owner.card()!.brief).toEqual({ state: "writing" });
    jest.advanceTimersByTime(1);
    owner.send(resetCommand(SESSION, owner.epoch));
    await timers.until(() => owner.messages.some(({ type }) => type === "command"));
    expect(owner.card()!.brief).toEqual({ state: "none" });
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.pass(5);
    expect(next.requests).toEqual([]);
    expect(recaps()).toEqual([]);
    expect(new CallRecords(ledger.database).briefsDue()).toEqual([]);

    // The call can still go on, and has its brief of what is said from now on.
    await timers.through(owner.call("POST", attempt));
    next.say("user", "Which tulips should I plant?");
    next.say("assistant", "The striped ones.");
    await timers.through(owner.call("DELETE", attempt));
    await timers.until(() => owner.card()!.brief.state === "ready");
    expect(owner.card()!.brief).toEqual({ state: "ready", text: NOTE });
  });

  test("has it written although a new connection failed and its hang-up is unconfirmed", async () => {
    const { attempt, recaps, start } = await stopped("still up");
    using timers = stoppedClock();
    const next = await start();
    const owner = await next.connect("resume");
    const refused = Promise.reject(
      Object.assign(new Error("Provider call close failed"), {
        code: "provider-hangup-unconfirmed",
        retryHangup: async () => {
          throw new Error("Still offline");
        },
      }),
    );
    refused.catch(() => {});
    next.connectsAfter(refused);
    await timers.through(owner.call("POST", attempt).catch(() => {}));
    expect(next.connects()).toBe(1);
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.until(() => owner.card()!.brief.state === "ready");
    expect(next.requests).toHaveLength(1);
    expect(recaps()).toEqual([RECAP]);
  });

  test("takes a recap for outside text if no recap says what the call was told", async () => {
    const { ledger, start } = await stopped("still up");
    using timers = stoppedClock();
    const next = await start();
    const owner = await next.connect("resume");
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.until(() => owner.card()!.brief.state === "ready");
    expect(ledger.database.query("SELECT trust FROM context_pointers").all()).toEqual([
      { trust: "untrusted_external" },
    ]);
  });
});

describe("a ledger of another release", () => {
  const RECORDS = `
    CREATE TABLE call_records (
      voice_session_id TEXT NOT NULL,
      call_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),
      brief TEXT,
      PRIMARY KEY (voice_session_id, call_id)
    ) STRICT;
    INSERT INTO call_records (voice_session_id, call_id, started_at, ended_at, private, brief)
    SELECT voice_session_id, call_id, started_at, ended_at, private, brief FROM newer;
  `;
  /** How the calls were kept, by the last release that kept them so. */
  const EARLIER = {
    "v15.24.2": "",
    "v15.30.2": RECORDS,
    "v16.2.4": `${RECORDS} ALTER TABLE call_records ADD COLUMN told TEXT;`,
  };

  test.each(Object.entries(EARLIER))("is taken over from %s", async (_release, earlier) => {
    const { ledger, start } = await stopped("still up");
    ledger.database.exec(
      `ALTER TABLE call_records RENAME TO newer; ${earlier} DROP TABLE newer;
       DELETE FROM call_episode_summaries;`,
    );

    using timers = stoppedClock();
    const next = await start();
    const device = await next.connect("resume");
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.pass(5);
    // Nobody knows which of these the release before had given up on, so only the owner asks. A
    // call without any record may even have been kept out of memory.
    expect(device.card()!.brief.state).toBe(earlier ? "missing" : "none");
    expect(next.requests).toEqual([]);

    const later = { desktopAttemptId: crypto.randomUUID() };
    await timers.through(device.call("POST", later));
    talk(next);
    await timers.through(device.call("DELETE", later));
    await timers.until(() => device.cards().some(({ brief }) => brief.state === "ready"));
    expect(new CallRecords(ledger.database).briefsDue()).toEqual([]);
  });

  test("still serves v16.2.4 after a rollback", async () => {
    const { ledger, attempt, start } = await stopped("still up");
    const { database } = ledger;
    const [callId, startedAt] = [attempt.desktopAttemptId, new Date().toISOString()];

    // What that release does to the table, in its own words.
    const columns = database.query<{ name: string }, []>("PRAGMA table_info(call_records)").all();
    expect(columns.some(({ name }) => name === "told")).toBe(true);
    const open = database.query(`
      INSERT INTO call_records (voice_session_id, call_id, started_at, private, told)
      VALUES (?, ?, ?, ?, '{}')
      ON CONFLICT DO UPDATE SET
        ended_at = NULL, brief = NULL, private = max(private, excluded.private),
        told = (SELECT json_group_object(key, json('true')) FROM json_each(call_records.told)
                WHERE value)
    `);
    const end = database.query(`
      UPDATE call_records SET ended_at = ?, private = max(private, ?)
      WHERE voice_session_id = ? AND call_id = ?
    `);
    const saveBrief = database.query(`
      UPDATE call_records SET brief = ?, told = json_patch(?, told)
      WHERE voice_session_id = ? AND call_id = ? AND private = 0
    `);
    const adopt = database.query(`
      INSERT OR IGNORE INTO call_records (voice_session_id, call_id, started_at, ended_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const id of [callId, "a later call"]) {
      open.run(SESSION, id, startedAt, 0);
      end.run(startedAt, 0, SESSION, id);
      saveBrief.run(BRIEF, "{}", SESSION, id);
    }
    // It saves her own recap before the brief.
    const recap = new CallEpisodeStore(database).save({
      episodeId: "recap",
      voiceSessionId: SESSION,
      providerSessionId: "live_1",
      startedAt,
      endedAt: startedAt,
      registerArc: "friendly",
      summary: RECAP,
      openLoops: [],
      topics: [],
      turnCount: 3,
      source: "synthesized",
    });
    adopt.run(SESSION, "an old call", startedAt, startedAt);

    // And after the next update, nothing of that release is written again.
    using timers = stoppedClock();
    const next = await start();
    const device = await next.connect("resume");
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.pass(5);
    expect(next.requests).toEqual([]);
    expect(device.card()!.brief).toEqual({ state: "ready", text: BRIEF });
    expect(new CallEpisodeStore(database).ofLeg("live_1")).toEqual(recap);
    expect(new CallRecords(database).briefsDue()).toEqual([]);
  });
});

test("calls from before the cards show the recap she wrote, and never the quoted baseline", async () => {
  const host = await daemon();
  const { database } = host.ledger;
  const now = { writing: () => false, canWrite: true };
  try {
    const owner = await host.connect();
    const calls = new CallRecords(database);
    for (const [index, source] of ["synthesized", "deterministic", undefined].entries()) {
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      const leg = `live_${index + 1}`;
      await until(() => calls.list(SESSION, now)[index]?.brief.state === "ready");
      if (source)
        database
          .query("UPDATE call_episode_summaries SET source = ? WHERE provider_session_id = ?")
          .run(source, leg);
      else
        database.query("DELETE FROM call_episode_summaries WHERE provider_session_id = ?").run(leg);
    }
    database.exec("DELETE FROM call_records");
    // The oldest calls are also older than the usage table.
    database.exec("DELETE FROM voice_call_usage WHERE provider_session_id = 'live_1'");

    // The ledger recorded what the voice was given long before there were cards.
    const first = giveAnswer(host.ledger, owner.epoch, "live_1");
    const second = giveAnswer(host.ledger, owner.epoch, "live_2");

    const old = (await host.connect("resume")).cards();
    expect(old.map((card) => toldOn(card))).toEqual([[first], [second], undefined]);
    expect(old.map((card) => card.legs)).toEqual([["live_1"], ["live_2"], ["live_3"]]);
    expect(old.map((card) => card.brief)).toEqual([
      { state: "ready", text: RECAP },
      { state: "missing" },
      { state: "none" },
    ]);
    expect(calls.list(SESSION, { ...now, canWrite: false })[1]!.brief.state).toBe("none");

    // To follow what a card shows changes nothing of it.
    for (const card of old) {
      calls.noteShown(SESSION, card);
      expect(calls.noteShown(SESSION, card)).toBe(false);
    }
    expect(calls.list(SESSION, now).map(({ brief }) => brief)).toEqual(
      old.map(({ brief }) => brief),
    );

    // A brief that is written now moves none of them.
    calls.adopt(SESSION, old[1]!);
    const ids = calls.given(SESSION, old[1]!.legs).map(({ id }) => [id, false]);
    calls.saveBrief(SESSION, old[1]!.callId, BRIEF, Object.fromEntries(ids));
    const [, changed] = calls.list(SESSION, now);
    expect(changed!.brief.state).toBe("ready");
    expect(toldOn(changed!)).toEqual([second]);

    // A deleted session keeps nothing, and a late brief does not bring it back.
    purgeCallRecords(database, SESSION);
    calls.saveBrief(SESSION, old[1]!.callId, BRIEF);
    for (const table of ["call_records", "call_cards"])
      expect(database.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    database.query("DELETE FROM sessions WHERE session_id = ?").run(SESSION);
    expect(calls.list(SESSION, now).filter((card) => toldOn(card))).toEqual([]);
  } finally {
    await stop(host);
  }
});

test("the card of a call from before the verdicts keeps every answer it was given", async () => {
  const ledger = new Ledger(":memory:");
  const host = await daemon(ledger);
  const owner = await host.connect();
  await owner.call("POST");
  talk(host);
  const answer = giveAnswer(ledger, owner.epoch, "live_1");
  await owner.call("DELETE");
  await until(() => owner.card()?.brief.state === "ready");
  expect(toldOn(owner.card()!)).toBeUndefined();
  await host.runtime.close();

  // The table as an earlier daemon left it. Every start after that finds the column there.
  ledger.database.exec("ALTER TABLE call_records DROP COLUMN told");
  try {
    for (const _ of [1, 2]) {
      const next = await daemon(ledger);
      expect(toldOn((await next.connect("resume")).card()!)).toEqual([answer]);
      await next.runtime.close();
    }
  } finally {
    ledger.close();
  }
});

test("an earlier release writes calls in this ledger, and has nothing open for this one", () => {
  const ledger = new Ledger(":memory:");
  const { database } = ledger;
  try {
    const calls = new CallRecords(database);
    calls.open(SESSION, "call", at(0), false);
    calls.saveUnheard(SESSION, "call", { answers: { one: ["noted"] } });
    // As the release before this column opens a call: one that goes on, and a new one.
    const open = database.query(`
      INSERT INTO call_records (voice_session_id, call_id, started_at, private, told)
      VALUES (?, ?, ?, 0, '{}')
      ON CONFLICT DO UPDATE SET ended_at = NULL, brief = NULL
    `);
    for (const call of ["call", "later"]) open.run(SESSION, call, at(1));
    calls.saveUnheard(SESSION, "later", { looks: ["look"] });
    expect(calls.unheard(SESSION, "call")).toEqual({
      answers: { one: ["noted"] },
      parts: {},
      looks: [],
    });
    expect(calls.unheard(SESSION, "later")).toBeUndefined();

    // Its own ledger has no such column. Every start after the first finds it there.
    database.exec("ALTER TABLE call_records DROP COLUMN unheard");
    for (const _ of [1, 2])
      expect(new CallRecords(database).unheard(SESSION, "call")).toBeUndefined();
    calls.open(SESSION, "new", at(2), false);
    expect(calls.unheard(SESSION, "new")).toEqual({ answers: {}, parts: {}, looks: [] });
  } finally {
    ledger.close();
  }
});

const at = (minute: number) => new Date(Date.UTC(2026, 0, 2, 9, minute)).toISOString();

test("one call reads the same alone as among all of them", () => {
  const ledger = new Ledger(":memory:");
  const { database } = ledger;
  const calls = new CallRecords(database);
  const now = { liveCallId: "one-c", writing: (id: string) => id === "one-a", canWrite: true };
  try {
    const addSession = database.query(`
      INSERT INTO sessions (session_id, provider, history_generation, created_at, updated_at)
      VALUES (?, 'openai', 1, '', '')
    `);
    const addLeg = database.query(`
      INSERT INTO voice_call_usage (voice_session_id, provider_session_id, logical_call_id,
        pricing_version, seconds, first_seen_at, updated_at) VALUES (?, ?, ?, '1', 30, ?, '')
    `);
    const addTurn = database.query(`
      INSERT INTO session_events VALUES (?1, ?2, ?3, 1, 1, 1, 'timeline', ?4, NULL,
        json_object('ingestionPolicy', 'eligible', 'payload', json_object('text', ?5)), ?6)
    `);
    for (const session of ["one", "two"]) {
      addSession.run(session);
      // "a" recovered on "a:2". Its first leg is as old as "old" and "older": the usage table came later.
      for (const [leg, call] of [
        ["a:2", "a"],
        ["b", null],
        ["b2", "b1"],
        ["c", "c"],
      ] as const)
        addLeg.run(session, `${session}-${leg}`, call && `${session}-${call}`, at(leg.length));
      for (const [index, leg] of [
        "b:2",
        "old",
        "a",
        "a:2",
        "older",
        "b",
        "b1",
        "b2",
        "c",
      ].entries())
        for (const [turn, type] of ["UserTurnFinal", "AssistantTurnFinal"].entries()) {
          const sequence = index * 2 + turn + 1;
          const id = `voice:${session}-${leg}:${turn ? "assistant" : "user"}:${sequence}`;
          addTurn.run(
            session,
            sequence,
            id,
            type,
            `We talked about the ferry ${index}.`,
            at(index),
          );
        }
    }
    const all = calls.list("one", now);
    expect(all.map(({ legs }) => legs.map((leg) => leg.slice("one-".length)))).toEqual([
      ["b:2"],
      ["b"],
      ["c"],
      ["old"],
      ["b2", "b1"],
      ["a:2", "a"],
      ["older"],
    ]);
    for (const call of all) expect(calls.get("one", call.callId, now)).toEqual(call);
    expect(calls.get("one", "one-a:2", now)).toBeUndefined();
    expect(calls.get("one", "two-a", now)).toBeUndefined();
  } finally {
    ledger.close();
  }
});

test("each answer of a request says whether she told it, and one that she did not counts", () => {
  const ledger = new Ledger(":memory:");
  const { database } = ledger;
  const calls = new CallRecords(database);
  try {
    startSession(ledger, SESSION);
    connectCall(ledger, SESSION, "call", at(0));
    const [first, second] = ["Is it full?", "And the day after?"].map((asks) => {
      const id = exchange(ledger, SESSION, asks, "It is.");
      delegate(ledger, SESSION, "call", id, ledger.sessionEventSequence(SESSION));
      return { kind: "task", id, sessionId: SESSION } as const;
    });
    // Both were asked for the same thing.
    noteWork(database, second!, first);
    const row = () =>
      calls.get(SESSION, "call", { writing: () => false, canWrite: true })!.requests![0]!;
    const read = () => {
      const { isTold, results } = row();
      return { isTold, answers: results.map((result) => result.isTold) };
    };
    calls.end(SESSION, "call", at(1), false);
    calls.saveBrief(SESSION, "call", "It is full.", { [first!.id]: false, [second!.id]: true });
    expect(read()).toEqual({ isTold: false, answers: [false, true] });
    database.run("UPDATE call_records SET told = NULL");
    calls.saveBrief(SESSION, "call", "It is full.", { [first!.id]: true, [second!.id]: true });
    expect(read()).toEqual({ isTold: true, answers: [true, true] });

    // Its words go as soon as it is private, although the request was over and read before.
    expect(row()).toHaveProperty("words", first!.id);
    const { eventId } = ledger
      .replay(SESSION, 0)
      .events.find(({ type, taskId }) => type === "TaskAccepted" && taskId === first!.id)!;
    ledger.setEventIngestionPolicy(eventId, "exclude");
    expect(row()).not.toHaveProperty("words");
  } finally {
    ledger.close();
  }
});

const NOTE = "Part of this call is not shown here.";
const FERRY = /ferry|Port Ellen/iu;
const said = (host: Daemon) =>
  host.ledger.sessionChatMessages(SESSION).messages.map(({ text }) => text);
/** Lets the clock move on, so that nothing falls into the instant of the Reset. */
const clear = (host: Daemon, sessionId = SESSION) => {
  tick();
  reset(host.ledger, sessionId);
  tick();
};
const finish = (host: Daemon, title: string, summary: string) =>
  append(host.ledger, SESSION, {
    type: "TaskCompleted",
    taskId: `task-${title}`,
    payload: { summary },
  });
/** All that the newest call was told before it began. */
const toldAtStart = (host: Daemon) =>
  [host.instructions.at(-1)!, ...host.histories.at(-1)!].join("\n");
const nextCall = async (host: Daemon, sessionId = SESSION) => {
  const owner = await host.connect("resume", sessionId);
  await owner.call("POST");
  const told = toldAtStart(host);
  await owner.call("DELETE");
  return told;
};
const ended = (card: SessionCall | undefined) =>
  Boolean(card?.endedAt) && card!.brief.state !== "writing";

describe("after a Reset", () => {
  test("a call that went on tells only what was done since, and that something is missing", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      typedTask(host.ledger, owner.epoch, "Compare the ferry times");
      typedTask(host.ledger, owner.epoch, "Ask the ferry office");
      clear(host);
      host.say("user", "Then let us talk about the garden.");
      host.say("assistant", "Gladly, after your trip to Port Ellen.");
      typedTask(host.ledger, owner.epoch, "Order the tulips");
      finish(host, "Order the tulips", "The tulips are ordered");
      // It was asked for before the Reset and ends after it.
      finish(host, "Ask the ferry office", "The ferry office is closed.");
      await owner.call("DELETE");
      await until(() => ended(owner.card()));

      expect(host.requests).toEqual([]);
      expect(owner.card()!.brief).toEqual({
        state: "ready",
        text: `Completed: The tulips are ordered. ${NOTE}`,
      });
      const told = await nextCall(host);
      expect(told).toContain(`Completed: The tulips are ordered. ${NOTE}`);
      expect(told).not.toMatch(FERRY);
      expect(told).not.toContain("garden");
      // The owner still finds every word in the session itself.
      expect(said(host)).toContain("Which ferry should I take to Port Ellen?");
      expect(said(host)).toContain("Gladly, after your trip to Port Ellen.");
    } finally {
      await stop(host);
    }
  });

  test("a call of which only words are left says no more than that", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      giveAnswer(host.ledger, owner.epoch, "live_1");
      clear(host);
      talk(host);
      clear(host);
      talk(host);
      await owner.call("DELETE");
      await until(() => ended(owner.card()));
      expect(host.requests).toEqual([]);
      expect(owner.card()!.brief).toEqual({ state: "ready", text: NOTE });
      // Nobody could tell whether she told it, so the chat has it.
      expect(toldOn(owner.card()!)).toBeUndefined();
      const told = await nextCall(host);
      expect(told).toContain(NOTE);
      expect(told).not.toMatch(FERRY);
    } finally {
      await stop(host);
    }
  });

  test("no brief is begun for a call that had ended", async () => {
    const host = await daemon();
    const settled = Promise.withResolvers<void>();
    host.lastWordsAfter(settled.promise);
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(() => owner.card()?.endedAt);
      clear(host);
      // The last words were said before the Reset and arrive after it.
      host.say("user", "And the ferry back?");
      settled.resolve();
      await until(() => ended(owner.card()));
      expect(host.requests).toEqual([]);
      expect(owner.card()!.brief).toEqual({ state: "none" });
      const told = await nextCall(host);
      expect(told).not.toMatch(FERRY);
      expect(told).not.toContain(NOTE);
    } finally {
      await stop(host);
    }
  });

  test.each(["is being written", "was written"])(
    "a brief that %s stays the owner's, and no call hears of it",
    async (state) => {
      const host = await daemon();
      const gate = Promise.withResolvers<void>();
      host.replyWith(async () => {
        await gate.promise;
        return written();
      });
      try {
        const owner = await host.connect();
        await owner.call("POST");
        talk(host);
        await owner.call("DELETE");
        await until(() => host.requests.length === 1);
        if (state === "was written") {
          gate.resolve();
          await until(() => owner.card()?.brief.state === "ready");
        }
        clear(host);
        gate.resolve();
        await until(() => owner.card()?.brief.state === "ready");
        expect(owner.card()!.brief).toEqual({ state: "ready", text: BRIEF });
        // The recap a model wrote is not kept for her once the call is cleared.
        const kept = host.ledger.database
          .query<{ summary: string }, []>("SELECT summary FROM call_episode_summaries")
          .all();
        expect(kept.map(({ summary }) => summary === RECAP)).toEqual([state === "was written"]);
        const told = await nextCall(host);
        expect(told).not.toMatch(FERRY);
        expect(told).not.toContain(NOTE);
        expect(host.requests).toHaveLength(1);
      } finally {
        await stop(host);
      }
    },
  );

  test("a recap is not asked for if the Reset comes while the Brain opens a thread for it", async () => {
    const host = await daemon();
    const ready = Promise.withResolvers<void>();
    host.opensAfter(ready.promise);
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "writing");
      clear(host);
      ready.resolve();
      await until(() => ended(owner.card()));
      expect(host.requests).toEqual([]);
    } finally {
      await stop(host);
    }
  });

  test("a missing brief is not offered again, because writing it would read the call", async () => {
    const host = await daemon();
    host.replyWith(async () => ({ summary: RECAP, ownerBrief: "" }));
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "missing" && owner.card()!.endedAt);
      clear(host);
      const before = owner.cards().length;
      const { callId } = owner.card()!;
      owner.send({ type: "session.call.brief", sessionId: SESSION, callId });
      await until(() => owner.cards().length > before);
      expect(owner.card()!.brief).toEqual({ state: "none" });
      expect(host.requests).toHaveLength(1);
    } finally {
      await stop(host);
    }
  });

  test("a restart and a reconnect change nothing", async () => {
    const ledger = new Ledger(":memory:");
    const desktopAttemptId = crypto.randomUUID();
    const host = await daemon(ledger);
    const owner = await host.connect();
    await owner.call("POST", { desktopAttemptId });
    talk(host);
    clear(host);
    host.say("user", "Now for the garden.");
    host.say("assistant", "Tulips, as you like them.");
    await host.runtime.close();

    const next = await daemon(ledger);
    try {
      const back = await next.connect("resume");
      await back.call("POST", { desktopAttemptId });
      // The call that goes on keeps what was said in it since.
      expect(next.histories.at(-1)).toEqual(["Now for the garden.", "Tulips, as you like them."]);
      expect(toldAtStart(next)).not.toMatch(FERRY);
      // So does work that it hands over.
      expect(ledger.liveCallId(SESSION)).toBe(back.card()!.callId);
      // Words that today's date, which she is told as well, cannot say.
      next.say("user", "Plant them by the gazebo.");
      next.say("assistant", "Before the ferry leaves, then.");
      await back.call("DELETE", { desktopAttemptId });
      await until(() => ended(back.card()));
      expect(next.requests).toEqual([]);
      expect(back.card()!.brief).toEqual({ state: "ready", text: NOTE });

      const told = await nextCall(next);
      expect(told).toContain(NOTE);
      expect(told).not.toMatch(FERRY);
      expect(told).not.toMatch(/tulips|gazebo/iu);
    } finally {
      await next.runtime.close();
      ledger.close();
    }
  });

  test("the next call is remembered as always", async () => {
    const host = await daemon();
    try {
      const owner = await host.connect();
      await owner.call("POST");
      talk(host);
      clear(host);
      await owner.call("DELETE");
      await until(() => ended(owner.card()));
      const again = await host.connect("resume");
      await again.call("POST");
      host.say("user", "Which tulips should I plant this year?");
      host.say("assistant", "The striped ones did well last spring.");
      host.replyWith(async () => ({
        summary: "They chose striped tulips.",
        ownerBrief: "Tulips.",
      }));
      await again.call("DELETE");
      await until(() => again.cards().some(({ brief }) => brief.state === "ready"));
      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]).not.toMatch(FERRY);
      const told = await nextCall(host);
      expect(told).toContain("They chose striped tulips.");
      expect(told).toContain("The striped ones did well last spring.");
    } finally {
      await stop(host);
    }
  });
});

describe("after a Reset of another session", () => {
  const OTHER = "sess-other";
  /** A call in the main session was recapped, and one in another session is up. */
  const twoCalls = async (firstCall?: (host: Daemon) => void, ledger?: Ledger) => {
    const host = await daemon(ledger);
    const owner = await host.connect();
    await owner.call("POST");
    talk(host);
    await owner.call("DELETE");
    await until(() => owner.card()?.brief.state === "ready");
    firstCall?.(host);
    const other = await host.connect("start", OTHER);
    await other.call("POST");
    return { host, other };
  };
  const repeat = (host: Daemon) => {
    host.say("user", "When do we leave again?", OTHER);
    host.say("assistant", "With the nine o'clock ferry to Port Ellen.", OTHER);
  };

  test("a call that was told of it counts as one that had the Reset", async () => {
    const { host, other } = await twoCalls();
    try {
      expect(toldAtStart(host)).toMatch(FERRY);
      const asked = host.requests.length;
      clear(host);
      repeat(host);
      await other.call("DELETE");
      await until(() => ended(other.card()));
      expect(host.requests).toHaveLength(asked);
      expect(other.card()!.brief).toEqual({ state: "ready", text: NOTE });
      for (const session of [SESSION, OTHER])
        expect(await nextCall(host, session)).not.toMatch(FERRY);
    } finally {
      await stop(host);
    }
  });

  test("a brief that the owner asked for before the call was over stays on its card", async () => {
    const { host, other } = await twoCalls();
    try {
      host.say("user", "Is gravel any good for the path?", OTHER);
      host.say("assistant", "It is the best you can take.", OTHER);
      using timers = stoppedClock();
      await timers.through(other.call("DELETE", { reason: "media-recovery" }));
      jest.advanceTimersByTime(60_000);
      await timers.until(() => Boolean(other.card()?.endedAt));
      const asked = { state: "ready", text: "You settled on gravel." } as const;
      host.replyWith(async () => ({ summary: "They chose gravel.", ownerBrief: asked.text }));
      const { callId } = other.card()!;
      other.send({ type: "session.call.brief", sessionId: OTHER, callId });
      await timers.until(() => other.card()!.brief.state === "ready");
      expect(other.card()!.brief).toEqual(asked);

      jest.advanceTimersByTime(1);
      reset(host.ledger, SESSION);
      jest.advanceTimersByTime(1);
      await timers.through(other.call("DELETE"));
      // The call is finished once it has a recap, which says no more than that.
      const recaps = host.ledger.database.query<{ summary: string }, [string]>(
        "SELECT summary FROM call_episode_summaries WHERE voice_session_id = ?",
      );
      await timers.until(() => recaps.all(OTHER).length > 0);
      expect(recaps.all(OTHER)).toEqual([{ summary: NOTE }]);
      const device = await timers.through(host.connect("resume", OTHER));
      expect(device.card()!.brief).toEqual(asked);
    } finally {
      await stop(host);
    }
  });

  /** The daemon stops while the other call is up, which was told of the ferry. */
  const cutOff = async (before?: (host: Daemon) => void) => {
    const ledger = new Ledger(":memory:");
    const { host, other } = await twoCalls(undefined, ledger);
    onTestFinished(() => ledger.close());
    expect(toldAtStart(host)).toMatch(FERRY);
    const attempt = { desktopAttemptId: crypto.randomUUID() };
    await other.call("DELETE");
    await until(() => ended(other.card()));
    await other.call("POST", attempt);
    host.say("user", "And the garden path?", OTHER);
    host.say("assistant", "Gravel is best.", OTHER);
    before?.(host);
    await host.runtime.close();
    const recaps = () =>
      ledger.database
        .query<{ summary: string }, [string]>(
          "SELECT summary FROM call_episode_summaries WHERE voice_session_id = ?",
        )
        .all(OTHER)
        .map(({ summary }) => summary);
    const start = async () => {
      const next = await daemon(ledger);
      onTestFinished(() => next.runtime.close());
      next.replyWith(async () => ({ summary: "They chose gravel.", ownerBrief: "Gravel." }));
      return next;
    };
    return { ledger, attempt, recaps, start };
  };

  test.each([
    "first",
    "second",
    "first, with only the card left to write",
    "first, with only the card written",
  ])("a call that a stop of the daemon cut short keeps its recap (%s start)", async (which) => {
    const { ledger, recaps, start } = await cutOff();
    if (which.endsWith("to write"))
      ledger.database
        .query(
          `UPDATE call_episode_summaries SET source = 'synthesized', summary = ?
             WHERE voice_session_id = ?`,
        )
        .run("They chose gravel.", OTHER);
    if (which.endsWith("card written"))
      ledger.database
        .query("UPDATE call_records SET brief = 'Gravel.' WHERE voice_session_id = ?")
        .run(OTHER);
    using timers = stoppedClock();
    if (which === "second") {
      const first = await start();
      const gate = Promise.withResolvers<void>();
      first.replyWith(async () => (await gate.promise, written()));
      jest.advanceTimersByTime(RECOVERY_MS);
      await timers.until(() => first.requests.length === 1);
      const closed = first.runtime.close();
      gate.resolve();
      await closed;
    }
    const next = await start();
    const other = await next.connect("resume", OTHER);
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.until(() => recaps().includes("They chose gravel."));
    await timers.until(() => other.card()!.brief.state === "ready");
    jest.advanceTimersByTime(1);
    reset(ledger, SESSION);
    expect(recaps()).toContain("They chose gravel.");
  });

  test("a call that was cut short and is coming back is still reached by it", async () => {
    const { ledger, attempt, start } = await cutOff();
    using timers = stoppedClock();
    const next = await start();
    const [owner, other] = [await next.connect("resume"), await next.connect("resume", OTHER)];
    const ready = Promise.withResolvers<void>();
    next.connectsAfter(ready.promise);
    const comesBack = other.call("POST", attempt);
    await timers.until(() => next.connects() === 1);
    // Meanwhile a call in the main session is up first.
    next.connectsAfter(undefined);
    await timers.through(owner.call("POST"));
    expect(next.requests).toEqual([]);
    ready.resolve();
    await timers.through(comesBack);
    jest.advanceTimersByTime(1);
    reset(ledger, SESSION);
    next.say("user", "And the hedge?", OTHER);
    next.say("assistant", "Trim it before the ferry.", OTHER);
    await timers.through(other.call("DELETE", attempt));
    await timers.until(() => ended(other.card()));
    expect(next.requests).toEqual([]);
    expect(other.card()!.brief).toEqual({ state: "ready", text: NOTE });
  });

  test("a call that comes back after its late recap is reached again", async () => {
    const { ledger, attempt, recaps, start } = await cutOff(repeat);
    using timers = stoppedClock();
    const next = await start();
    const other = await next.connect("resume", OTHER);
    jest.advanceTimersByTime(RECOVERY_MS);
    await timers.until(() => other.card()!.brief.state === "ready");
    // The recap of the ferry is too old to be told again at the return, but this call knows it.
    ledger.database
      .query("UPDATE call_episode_summaries SET ended_at = ? WHERE voice_session_id = ?")
      .run(new Date(Date.now() - 73 * 3_600_000).toISOString(), SESSION);
    await timers.through(other.call("POST", attempt));
    expect(next.instructions.at(-1)).not.toMatch(FERRY);

    const asked = next.requests.length;
    jest.advanceTimersByTime(1);
    reset(ledger, SESSION);
    expect(recaps()).toEqual([]);
    next.say("user", "When do we leave again?", OTHER);
    next.say("assistant", "With the nine o'clock ferry to Port Ellen.", OTHER);
    await timers.through(other.call("DELETE", attempt));
    await timers.until(() => ended(other.card()));
    expect(next.requests).toHaveLength(asked);
    expect(other.card()!.brief).toEqual({ state: "ready", text: NOTE });
    for (const session of [SESSION, OTHER]) {
      const later = await next.connect("resume", session);
      await timers.through(later.call("POST"));
      expect(toldAtStart(next)).not.toMatch(FERRY);
      await timers.through(later.call("DELETE"));
    }
  });

  test("a call that lost its media is reached also once the owner had its brief written", async () => {
    const { host, other } = await twoCalls();
    onTestFinished(() => stop(host));
    using timers = stoppedClock();
    await timers.through(other.call("DELETE", { reason: "media-recovery" }));
    jest.advanceTimersByTime(RECOVERY_MS);
    repeat(host);
    await timers.until(() => ended(other.card()));
    const { callId } = other.card()!;
    other.send({ type: "session.call.brief", sessionId: OTHER, callId });
    await timers.until(() => other.card()!.brief.state === "ready");

    const asked = host.requests.length;
    jest.advanceTimersByTime(1);
    reset(host.ledger, SESSION);
    await timers.through(other.call("POST"));
    host.say("user", "When was that again?", OTHER);
    host.say("assistant", "The ferry leaves at nine.", OTHER);
    await timers.through(other.call("DELETE"));
    await timers.until(() => ended(other.card()));
    expect(host.requests).toHaveLength(asked);
    expect(other.card()!.brief).toEqual({ state: "ready", text: NOTE });
  });

  test("one that was told nothing of it, or had ended, is recapped as always", async () => {
    // The first Reset comes before the other call, which therefore hears nothing of the session.
    const { host, other } = await twoCalls(clear);
    try {
      expect(toldAtStart(host)).not.toMatch(FERRY);
      clear(host);
      host.say("user", "Which tulips should I plant?", OTHER);
      host.say("assistant", "The striped ones.", OTHER);
      host.replyWith(async () => ({ summary: "They chose tulips.", ownerBrief: "Tulips." }));
      await other.call("DELETE");
      await until(() => ended(other.card()));
      expect(other.card()!.brief).toEqual({ state: "ready", text: "Tulips." });
      // The next call is told of these tulips, but has ended when they are cleared.
      const owner = await host.connect("resume");
      await owner.call("POST");
      expect(toldAtStart(host)).toContain("They chose tulips.");
      host.say("user", "And the garden path?");
      host.say("assistant", "Gravel is best.");
      host.replyWith(async () => ({ summary: "They chose gravel.", ownerBrief: "Gravel." }));
      await owner.call("DELETE");
      await until(() => owner.card()?.brief.state === "ready");
      clear(host, OTHER);
      expect(await nextCall(host, OTHER)).toContain("They chose gravel.");
    } finally {
      await stop(host);
    }
  });
});
