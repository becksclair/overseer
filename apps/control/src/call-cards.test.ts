import { describe, expect, test } from "bun:test";
import type { OperatorContract } from "@overseer/operator-contract";
import type { EventEnvelope, SessionCall } from "@overseer/protocol";
import type { MemoryObserver } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { CallRecords, purgeCallRecords } from "./call-records.ts";
import { Ledger } from "./ledger.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";
import { createOperatorRuntime } from "./runtime.ts";

const SESSION = "sess-cards";
const RECAP = "They settled the ferry and left the hotel open.";
const BRIEF = "You settled on the nine o'clock ferry to Port Ellen. The hotel is still open.";

const written = async () => ({ summary: RECAP, ownerBrief: BRIEF });

/** A daemon whose Brain answers the closing request of a call with `reply`. */
async function daemon(ledger = new Ledger(":memory:")) {
  const instructions: string[] = [];
  const requests: string[] = [];
  const excluded = new Set<string>();
  let reply: () => Promise<unknown> = written;
  let lastWords: Promise<void> | undefined;
  let observer: MemoryObserver | undefined;
  /** What the call was each time that memory heard of new words. */
  const spoke: ("open" | "closed")[] = [];
  let leg = ledger.database.query("SELECT 1 FROM voice_call_usage").all().length;
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    excludeSessionFromHindsight: (sessionId) => Boolean(excluded.add(sessionId)),
    isSessionExcludedFromHindsight: (sessionId) => excluded.has(sessionId),
    hindsight: {
      bind: () => ({
        tools: [],
        invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
      }),
      spoke: (sessionId) => void spoke.push(runtime.openCall(sessionId) ? "open" : "closed"),
    },
    openAiRealtime: {
      async createCall({ persona }: { persona: { effectiveLiveInstructions: string } }) {
        instructions.push(persona.effectiveLiveInstructions);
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
        async createEphemeral() {
          return {
            async events() {
              return (async function* () {
                yield { kind: "assistant-text", text: JSON.stringify(await reply()) };
                yield { kind: "completed" };
              })();
            },
            async dispatch({ text }: { text: string }) {
              requests.push(text);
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
    requests,
    spoke,
    settleTurns: () =>
      observer!.turnsSettled({ voiceSessionId: SESSION, providerSessionId: `live_${leg}` }),
    exclude: (sessionId: string) => excluded.add(sessionId),
    lastWordsAfter: (settled: Promise<void>) => (lastWords = settled),
    replyWith: (next: () => Promise<unknown>) => (reply = next),
    say(role: "user" | "assistant", text: string, sessionId = SESSION) {
      runtime.recordVoiceTurn({
        voiceSessionId: sessionId,
        providerSessionId: `live_${leg}`,
        role,
        text,
        startMs: (spokenAt += 100),
      });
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

const failTask = (ledger: Ledger, epoch: number, title: string) =>
  ledger.appendEvent(SESSION, epoch, {
    eventId: crypto.randomUUID(),
    source: "operator",
    ingestionPolicy: "eligible",
    type: "TaskFailed",
    taskId: `task-${title}`,
    payload: { code: "failed", message: "It did not work.", retryable: false },
  });

const talk = (host: Daemon) => {
  host.say("user", "Which ferry should I take to Port Ellen?");
  host.say("assistant", "The nine o'clock one leaves you the afternoon.");
};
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
      await timers.through(owner.call("POST"));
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

  test("a reconnect stays inside one call, and only a call that never returns ends", async () => {
    const host = await daemon();
    const desktopAttemptId = crypto.randomUUID();
    try {
      const owner = await host.connect();
      await owner.call("POST", { desktopAttemptId });
      talk(host);
      await owner.call("DELETE", { desktopAttemptId, reason: "media-recovery" });
      expect(owner.cards().every((card) => card.endedAt === null)).toBe(true);
      expect((await host.connect("resume")).card()?.endedAt).toBeNull();

      const back = await host.connect("resume");
      await back.call("POST", { desktopAttemptId });
      host.say("user", "Book the ferry then.");
      host.say("assistant", "Booked for nine.");
      await until(() => back.card()?.legs.length === 2);
      await back.call("DELETE", { desktopAttemptId });
      await until(() => back.card()?.brief.state === "ready");
      expect(new Set(back.cards().map((card) => card.callId))).toEqual(new Set([desktopAttemptId]));
      expect(back.card()).toMatchObject({ legs: ["live_1", "live_2"] });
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
    new CallRecords(ledger.database).exclude(SESSION);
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
      new CallRecords(host.ledger.database).exclude(SESSION);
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

    const old = (await host.connect("resume")).cards();
    expect(old.map((card) => card.legs)).toEqual([["live_1"], ["live_2"], ["live_3"]]);
    expect(old.map((card) => card.brief)).toEqual([
      { state: "ready", text: RECAP },
      { state: "missing" },
      { state: "none" },
    ]);
    expect(calls.list(SESSION, { ...now, canWrite: false })[1]!.brief.state).toBe("none");

    // A deleted session keeps nothing, and a late brief does not bring it back.
    calls.adopt(SESSION, old[1]!);
    purgeCallRecords(database, SESSION);
    calls.saveBrief(SESSION, old[1]!.callId, BRIEF);
    expect(database.query("SELECT * FROM call_records").all()).toEqual([]);
  } finally {
    await stop(host);
  }
});
