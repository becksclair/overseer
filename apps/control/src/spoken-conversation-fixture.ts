import {
  createWatchTriage,
  type EntryJudges,
  type HeardJudge,
  type JobJudge,
  OpenAiLiveGateway,
  type LiveGatewayOptions,
  type PromiseJudge,
} from "@overseer/provider-openai";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import type { HindsightIntegration } from "./hindsight-capture.ts";
import { HindsightSpeech } from "./hindsight-live.ts";
import { HindsightReceipts, hindsightRetainRequest } from "./hindsight-receipts.ts";
import { Ledger } from "./ledger.ts";
import { choosePersona } from "./phone-runtime-fixture.ts";
import type { LiveContextFixture } from "./live-context-briefing.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import type { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { type FakeOperator, managerFor, resetCommand } from "./runtime-fixture.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";

const ADMIN_TOKEN = "admin-token";

/** Reads no goodbye in a call, and finds nothing to leave out of what a job wrote. */
export const NO_GOODBYE: EntryJudges = {
  lines: async () => ({ gone: [], unfinished: [], polite: [] }),
  farewell: async () => "none",
  toldWrong: async () => [],
};

/** A call through the real gateway, runtime and ledger, with made-up verdicts. */
export async function conversation({
  personaId,
  judgeScreen,
  classify = async () => "unsure",
  camera,
  mayUseComputer = false,
  othersHaveScreen = false,
  goesOn,
  onSpoke,
  isBriefed = true,
  operator,
  isCoding = false,
  liveContext,
  t3Inspector,
  answer,
  onError,
  phoneLinePassphrase,
  judgeJob,
  judgeHeard,
  judgePromise,
}: {
  personaId?: string;
  judgeScreen: NonNullable<LiveGatewayOptions["judgeScreen"]>;
  classify?: LiveGatewayOptions["classify"];
  camera?: { on: boolean };
  /** With the computer in use, words are recorded only once they are judged. */
  mayUseComputer?: boolean;
  /**
   * Somebody else on the phone can also be asking about a screen, so their words can wait for a judge.
   * The daemon never allows it, and this shows what would become of such words.
   */
  othersHaveScreen?: boolean;
  /** Called where the daemon starts to save what was said. */
  onSpoke?: () => void;
  /** Whether a call starts with recaps of earlier ones, beside the history. */
  isBriefed?: boolean;
  /** The device was on a call when the daemon stopped, and comes back to it. */
  goesOn?: { ledger: Ledger; created: string[] };
  /** Runs what a call delegates, as the Brain does. Without one, nothing runs. */
  operator?: FakeOperator;
  /** The operator is a T3 worker and not the Brain. */
  isCoding?: boolean;
  /** What the owner's own calls start with besides the conversation. */
  liveContext?: LiveContextFixture;
  /** What T3 Code shows of the threads that `watch` names. */
  t3Inspector?: T3ReadOnlyInspector;
  /** Until then the provider does not answer a new call. */
  answer?: () => Promise<void> | undefined;
  onError?: (error: unknown) => void;
  phoneLinePassphrase?: PhoneLinePassphraseStore;
  /** Reads what they were told on a call that is over. */
  judgeJob?: JobJudge;
  /** Reads on a call what she has told them. Without it nothing is followed there. */
  judgeHeard?: HeardJudge;
  /** Whether she promised to see to it. With this the daemon gets what the call hands over. */
  judgePromise?: PromiseJudge;
}) {
  const ledger = goesOn?.ledger ?? new Ledger(":memory:");
  if (personaId) choosePersona(ledger, personaId);
  const created = goesOn?.created ?? [];
  /** What went to the provider on the sockets of the calls. */
  const sent: string[] = [];
  if (operator) {
    ledger.operatorDriver = isCoding ? "t3" : "brain";
    if (!isCoding) operator.target.projectId = BRAIN_PROJECT_ID;
  }
  let receive!: (data: string) => void;
  const isOwners = (session: string) => runtime.sessionTrustTier(session) === "owner";
  const hasScreen = (session: string) => othersHaveScreen || isOwners(session);
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall: (request) => judgePromise && runtime.handleOpenAiFunctionCall(request),
    onVisualQuestion() {},
    isExternalPhoneSession: (session) => !isOwners(session),
    activeTask: (session) => runtime.activeTaskInstruction(session),
    activeWork: (session, callId) => runtime.activeWork(session, callId),
    openWork: (session) => runtime.openWork(session),
    doneWork: (session, leg) => runtime.doneWork(session, leg),
    finishedWork: (session, leg) => runtime.finishedWork(session, leg),
    waitingTask: (session) => runtime.waitingTask(session),
    canInspectScreen: (session) => !camera && hasScreen(session),
    cameraOn: () => camera?.on ?? false,
    desktopMode: (session) => (mayUseComputer && hasScreen(session) ? "read" : undefined),
    classify,
    judgeScreen,
    judgePromise: judgePromise ?? (async () => false),
    ...(judgeHeard && { judgeHeard }),
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    ...(onError && { onError }),
    fetch: async (_url, init) => {
      created.push(String(init?.body));
      await answer?.();
      return Response.json({
        session: { id: `live-${created.length}` },
        transport: { sdp: "v=0\r\nanswer" },
      });
    },
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receive = callback;
      },
      send: (data) => void sent.push(String(data)),
      close() {},
    }),
    timing: {
      userTurnGapMs: 20,
      assistantTurnGapMs: 20,
      missedDelegationMs: 20,
      screenRetryMs: [5, 5],
    },
  });
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    openAiRealtime: gateway,
    operators: operator ? managerFor(operator) : new IdleOperatorManager(),
    liveContextEnabled: isBriefed,
    ...(onError && { onError }),
    ...(phoneLinePassphrase && { phoneLinePassphrase }),
    ...(judgeJob && { judgeJob, judgeEntry: NO_GOODBYE }),
    ...(liveContext && { liveContextFixture: liveContext }),
    ...(t3Inspector && {
      t3Inspector,
      triageWatchEvent: createWatchTriage({ apiKey: "synthetic" }),
      adminToken: ADMIN_TOKEN,
    }),
    // Her own hang-up ends the call at the provider, as in the daemon.
    phoneCallControl: {
      endCall: async ({ sessionId }) => void gateway.closeCall(sessionId),
      async sendDtmf() {},
    },
    ...(onSpoke && {
      hindsight: { spoke: onSpoke } as unknown as HindsightIntegration,
    }),
    ...(camera && {
      camera: {
        isOn: () => camera.on,
        closeSession: () => void (camera.on = false),
        closeConnection() {},
        closeAll() {},
        recentLog: () => [],
      } as unknown as NonNullable<Parameters<typeof createOperatorRuntime>[0]["camera"]>,
    }),
  });
  const sessionId = "sess-ordinary";
  const connect = (type: "start" | "resume") =>
    openSocket(runtime.port!, {
      type,
      ...(type === "resume" && { afterSequence: 0 }),
      provider: "openai",
      sessionId,
      owner: "desktop",
    });
  let socket = await connect(goesOn ? "resume" : "start");
  /** The device loses its connection to the daemon and gets a new one. */
  const reconnect = async () => {
    socket.close();
    socket = await connect("resume");
  };
  const call = (method: "POST" | "DELETE", extra: object = {}) =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch: socket.epoch,
        ...(method === "POST" && { sdp: "v=0\r\n" }),
        ...extra,
      }),
    });
  /** The owner has a coding thread watched, or no longer. */
  const watch = async (threadId: string, on = true) => {
    const url = `http://127.0.0.1:${runtime.port}/v1/t3/watches`;
    const response = await fetch(on ? url : `${url}/${encodeURIComponent(threadId)}`, {
      method: on ? "POST" : "DELETE",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      ...(on && { body: JSON.stringify({ threadId }) }),
    });
    if (!response.ok) throw new Error(await response.text());
  };
  const postAsAdmin = async (path: string, body: object) => {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await response.text());
  };
  /** A script of the owner reports how a build ended. She is to say it, or only to know it. */
  const reportBuild = async (
    kind: string,
    summary: string,
    action: "nudge" | "silent" = "nudge",
  ) => {
    const source = "build";
    await postAsAdmin("watch-rules", { name: "Builds", source, kinds: [kind], action });
    await postAsAdmin("watch-events", {
      source,
      subjectId: "atlas",
      kind,
      title: "Atlas",
      summary,
    });
  };
  const say = (role: "input" | "output", delta: string, start_ms: number, lasts = 50) =>
    receive(
      JSON.stringify({
        type: `session.${role}_transcript.delta`,
        event_id: `${role}-${start_ms}`,
        delta,
        start_ms,
        end_ms: start_ms + lasts,
      }),
    );
  /** The provider ends the call, before the app does. */
  const end = () => receive(JSON.stringify({ type: "session.closed", event_id: "end" }));
  /** The provider lets the call sleep after some quiet, or wakes it. */
  const setStandby = (on: boolean) =>
    receive(
      JSON.stringify({ type: on ? "session.paused" : "session.resumed", event_id: `sleep-${on}` }),
    );
  /** The provider shortens what the call remembers, so it is told again what it must not lose. */
  const compact = () => {
    for (const usage_ratio of [0.92, 0.31])
      receive(JSON.stringify({ type: "session.usage.updated", context_window: { usage_ratio } }));
  };
  /** What the ledger holds of the conversation, oldest first. */
  const kept = () =>
    ledger
      .replay(sessionId, 0)
      .events.flatMap((event) =>
        (event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal") &&
        event.ingestionPolicy === "eligible"
          ? [event.payload.text]
          : [],
      );
  const speech = new HindsightSpeech(new HindsightReceipts(ledger.database));
  /** Saves for memory what is complete by now, as the daemon does. */
  const remember = () => {
    const saved: string[] = [];
    for (;;) {
      const { threadGeneration } = ledger.operatorGeneration(sessionId)!;
      const scope = { sessionId, threadGeneration };
      const next = speech.next(scope, runtime.openCall(sessionId));
      if (!next) return saved;
      const request = hindsightRetainRequest(
        scope,
        "capture",
        `${threadGeneration}:${next.id}`,
        "synthetic",
        next.text,
      );
      if (!speech.reserve(request, next, runtime.openCall(sessionId)))
        throw new Error("What was just read could not be saved");
      saved.push(...next.text.split("\n"));
    }
  };
  const reset = () => {
    const { threadGeneration, contextEpoch } = ledger.operatorGeneration(sessionId)!;
    const id = `reset-${threadGeneration}`;
    socket.send(resetCommand(sessionId, socket.epoch, id, threadGeneration, contextEpoch));
    return () => ledger.operatorGeneration(sessionId)?.threadGeneration === threadGeneration + 1;
  };
  const stop = async () => {
    socket.close();
    await runtime.close();
  };
  const close = async () => {
    await stop();
    ledger.close();
  };
  return {
    setStandby,
    call,
    reconnect,
    reportBuild,
    say,
    watch,
    end,
    compact,
    kept,
    created,
    sent,
    runtime,
    close,
    stop,
    remember,
    reset,
    ledger,
    gateway,
    ids: () => ({ voiceSessionId: sessionId, providerSessionId: `live-${created.length}` }),
  };
}
