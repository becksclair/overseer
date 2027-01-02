/** Work the owner types in the app, on the real daemon runtime with scripted models. */
import { expect } from "bun:test";
import { BrainOperatorManager, fence, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import {
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_GLM_MODEL,
  type OperatorContract,
  type OperatorDispatchContext,
  type OperatorEvent,
  type OperatorToolBinding,
  OperatorUnavailableError,
} from "@overseer/operator-contract";
import type { CodingAnswers, CodingWorkerHost, CodingWorkerState } from "@overseer/t3-operator";
import { PURCHASE_CARD_TOOL, type VoiceSettings, withBrainChoice } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  connect,
  daemonParts,
  onCleanup,
  outcomes,
  RecordingT3,
  recordsUsage,
} from "./brain-driver-daemon.ts";
import { askOwnerTool } from "./ask-owner.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { cardLanguage } from "./card-language.ts";
import type { Ledger, TaskDispatch } from "./ledger.ts";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import { changeRequestTool } from "./request-tools.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { parseThreadId } from "./brain-transcript-store.ts";
import { clockIn } from "./owner-clock.ts";
import { describeSaves } from "./standing-instructions.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { BRAIN_PROJECT_ID, DEFAULT_BRAIN_MODEL, OperatorDrivers } from "./operator-drivers.ts";
import { currentThread } from "./operator-lanes.ts";
import { codingTask } from "./purchase.ts";
import { createCodingWorkerLane } from "./worker-lane.ts";

export type Call = [name: string, args?: Record<string, unknown>];
/**
 * What the model does with one request: a tool call, which can depend on the request, an answer that
 * ends its run, or an error. `says` is the answer, or what comes with the call.
 */
export type Step =
  | Call
  | ((request: string) => Call | undefined)
  | { says: string; call?: Call }
  | "answers"
  | "fails";
export type Card = { approvalId: string; state: string; taskId: string; reason?: string };

export const CARDS = { actionApprovalCards: 1, pluginApprovalCards: 1, messageApprovalCards: 1 };

type NotedCall = { tool: string; arguments: object };
const callAgain = ({ tool, arguments: given }: NotedCall) => ({
  code: `return await tools.${tool}(${JSON.stringify(given)});`,
});
/** What a worker on the real loop does once a message whose card had stayed open is approved. */
export const repeatsApproved = (): Step[] => [
  ["read_approved_call", {}],
  (request) => {
    const messages = JSON.parse(request) as { role: string; content: unknown }[];
    const read = String(messages.findLast(({ role }) => role === "tool")!.content);
    const noted = JSON.parse(read.slice(read.indexOf("{"), read.lastIndexOf("}") + 1));
    return ["codemode", callAgain(noted as NotedCall)];
  },
];

/** The client name of an enrolled phone or tablet, which its connections share. */
export const phoneClient = (deviceId: string) => `android:${deviceId}`;

/** Only a worker is offered this. */
const isOfWorker = (tools: string[]) => tools.includes("report_result");

/** Only she is offered this, when nobody waits for her and she tells the owner of ended work. */
const isOnHerOwn = (tools: string[]) => tools.includes("write_to_owner");

/** The model sees only messages and tools, and the threads of both lanes have the same tools. */
const OF_CHAT = " Thread of the chat.";
const markedAsChat = (context: OperatorDispatchContext | undefined) => {
  if (!context?.tools) return context;
  const tools = context.tools.tools.map((tool) =>
    tool.name === changeRequestTool.name
      ? { ...tool, description: tool.description + OF_CHAT }
      : tool,
  );
  return { ...context, tools: { ...context.tools, tools } };
};

/**
 * The real daemon runtime, attachment store, Brain operator, worker coordinator and plugin pool,
 * with scripted models and a made-up messaging plugin. The owner is on the desktop, or on the
 * enrolled phone that `owner` names.
 */
export async function startTypedWork(
  runtimeOptions:
    | Partial<OperatorRuntimeOptions>
    | ((ledger: Ledger) => Partial<OperatorRuntimeOptions>) = {},
  /**
   * Whether what the owner types gets a thread of its own, from the next start of the daemon on. It
   * runs the same scripted model unless a goal test also needs the loopback Codex provider.
   */
  chatLane: { isOn: boolean; goalsAcrossProviders?: boolean } = { isOn: false },
  /** The desktop app runs on the Mac that it can hand over. */
  ownsMac = false,
  /** The workers run on the real loop as well, and follow the same scripted model as she does. */
  hasRealWorkers = false,
) {
  const {
    directory,
    openLedger,
    start,
    fixture: codex,
  } = await daemonParts((request) => {
    const client = request.headers.get("x-client-id");
    return client?.startsWith("android:")
      ? { kind: "device", deviceId: client.slice("android:".length) }
      : { kind: "admin", ...(ownsMac && { ownedDesktop: true }) };
  });
  const keyFile = join(directory, "fireworks.key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });
  const model = startCompletionsFixture();
  onCleanup(() => model.stop());
  let ledger = openLedger("brain");
  const messenger = await installMessenger(directory, ledger);
  let workersOf = messenger.workers;
  const extra = typeof runtimeOptions === "function" ? runtimeOptions(ledger) : runtimeOptions;

  /** What a worker waits for before it sends. */
  let mayStart: Promise<void> | undefined;
  /** What a worker waits for after it has sent, before it reports back. */
  let mayReport: Promise<void> | undefined;
  /** What each worker was told: its system prompt and its task. */
  const workers: { prompt: string; task: string }[] = [];
  /** What the workers do instead of the file work below. */
  let helper:
    | ((tools: OperatorToolBinding, given: string, signal: AbortSignal) => Promise<string>)
    | undefined;
  const brain = makeFakeBrainFactory(async (agentId, given, _turn, tools, signal) => {
    workers.at(-1)!.task = given;
    await mayStart;
    const own = tools as OperatorToolBinding;
    if (own.tools.some(({ name }) => name === "read_approved_call")) {
      const noted = await own.invoke("read_approved_call", {}, { toolCallId: "read" });
      const { data } = noted as unknown as { data: NotedCall };
      // The order has to be opened again first, so no script makes that call as it stands.
      if (data.tool === PURCHASE_CARD_TOOL) return helper!(own, given, signal!);
      const code = callAgain(data);
      return JSON.stringify(await own.invoke("codemode", code, { toolCallId: "again" }));
    }
    if (helper) return helper(tools as OperatorToolBinding, given, signal!);
    if (given === "Break off") throw new Error("The worker's model broke off");
    if (given.startsWith("Write ")) {
      // The statement and instructions appended to the job aren't part of the text.
      const message = JSON.stringify({
        text: given.slice("Write ".length).split("\n\n")[0],
        proof: "v1",
      });
      const code = `return await tools.messenger.send_message(${message});`;
      return JSON.stringify(
        await (tools as OperatorToolBinding).invoke("codemode", { code }, { toolCallId: "write" }),
      );
    }
    const call = { to: given, caption: "Here", media: { mime_type: "text/plain" } };
    const { prompt } = workers.at(-1)!;
    const [original, photo] = [/overseer-file:[^ ]+/, /overseer-file:[^ ]+-photo/].map((ref) =>
      ref.exec(prompt),
    );
    const media = {
      ...call.media,
      data_base64: (given.includes("original") ? original : (photo ?? original))?.[0],
    };
    // This one files its result first and acts afterwards.
    if (given.startsWith("Filed "))
      await (tools as OperatorToolBinding).invoke(
        "report_result",
        { outcome: "unknown", decision: "Noting it", uncertain: "Whether it is kept" },
        { toolCallId: "report" },
      );
    const tool = { Note: "remember", Filed: "remember", Post: "post", Look: "look" }[
      given.split(" ", 1)[0]!
    ];
    // An entry is only what the owner said, without what is appended to the job.
    const entry = given.startsWith("Enter ") && { text: given.split("\n\n")[0] };
    const code = entry
      ? `return await tools.messenger.add_entry(${JSON.stringify(entry)});`
      : tool
        ? `return await tools.messenger.${tool}(${JSON.stringify({ text: given })});`
        : `return await tools.messenger.attach(${JSON.stringify({ ...call, media })});`;
    const run = (await (tools as OperatorToolBinding).invoke(
      "codemode",
      { code },
      { toolCallId: "attach" },
    )) as { source: string; sourceLabels: unknown };
    // A real worker keeps what it read, so that others can tell what its answer rests on.
    ledger.subagents.transcripts.commit(`subagent:${agentId}`, {
      kind: "message",
      payload: JSON.stringify({
        message: {
          role: "toolResult",
          content: [{ type: "text", text: fence("a".repeat(32), run.source, run) }],
          details: { sourceLabels: run.sourceLabels },
        },
      }),
    });
    await mayReport;
    return JSON.stringify(run);
  });
  const { createSubagent } = brain;
  brain.createSubagent = (agentId, selection, prompt, options) => {
    workers.push({ prompt, task: "" });
    return createSubagent(agentId, selection, prompt, options);
  };
  /** Conversations whose provider is out of reach. */
  const outages = new Set<string>();
  /** What a request waits for before its thread gets it. */
  let beforeDispatch: (() => Promise<void>) | undefined;
  let mayStartRequest: Promise<void> | undefined;
  /** The tools that the last request got, as the daemon bound them. */
  let bound: OperatorToolBinding | undefined;
  /** Puts an event into those of a thread. */
  const threads = new Map<string, (event: OperatorEvent) => void>();
  /** What the owner answered to the questions of a thread. */
  const answers: string[][][] = [];
  /** Requests reach their threads, and nobody can tell. */
  let losesReceipts = false;
  let runtime: Awaited<ReturnType<typeof start>>["runtime"] | undefined;
  let coordinator: BrainSubagentCoordinator;
  async function startDaemon() {
    const manager = new BrainOperatorManager({
      projectId: BRAIN_PROJECT_ID,
      systemPrompt: "Fixture prompt",
      foregroundSystemPrompt: (threadId) => {
        const { voiceSessionId } = parseThreadId(threadId);
        const ofTheCall = runtime!.externalPhoneOperatorContext(voiceSessionId);
        return ["Fixture prompt", ofTheCall].filter(Boolean).join("\n\n");
      },
      transcripts: ledger.brainTranscripts.transcripts,
      ...(chatLane.goalsAcrossProviders && {
        credentialsFile: await fixtureCredentials(),
        baseUrl: codex.baseUrl,
      }),
      fireworksKeyFile: keyFile,
      fireworksTestBaseUrl: model.baseUrl,
      onUsage: recordsUsage(ledger),
      describeSaves: (requests) => describeSaves(ledger.database, requests, clockIn("UTC")),
      ...(extra.procedureDiscovery && { proceduresInView: extra.procedureDiscovery.inView }),
    });
    coordinator = new BrainSubagentCoordinator({
      brain: hasRealWorkers ? manager : brain,
      store: ledger.subagents,
      ...(extra.procedureDiscovery && { procedures: extra.procedureDiscovery }),
      ...workersOf,
      resolveModel: () =>
        hasRealWorkers
          ? {
              instanceId: FIREWORKS_PROVIDER,
              model: FIREWORKS_BRAIN_MODEL,
              options: [{ id: "reasoningEffort", value: "low" }],
            }
          : { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
      onChanged: (id) => runtime?.workerResultsChanged(id),
      allowResults: (id) => runtime!.canHoldWorkerResults(id),
      ownerLanguage: (id) => cardLanguage(ledger, id),
      isOwnerIn: (id) => runtime!.isOwnerIn(id),
      openCards: {
        of: (id) => runtime!.openCardsOf(id),
        withdraw: (id) => runtime!.withdrawCardsOf(id),
        outliveCall: (id) => runtime!.hasCardToKeep(id),
      },
      waitsWithCards: (...wait) => runtime!.waitsWithCards(...wait),
      cardWaitEnded: (...wait) => runtime!.cardWaitEnded(...wait),
      takenOver: (...request) => runtime!.requestTakenOver(...request),
      readUpload: (id, upload) => runtime!.readUpload(id, upload),
      ...(extra.phoneFiles && { readPhoneFile: extra.phoneFiles.handOver }),
    });
    const other = { provider: FIREWORKS_PROVIDER, model: FIREWORKS_GLM_MODEL };
    const operators = new OperatorDrivers(
      new RecordingT3(),
      {
        manager,
        model: DEFAULT_BRAIN_MODEL,
        foreground: { provider: FIREWORKS_PROVIDER, model: FIREWORKS_BRAIN_MODEL },
        ...(chatLane.isOn && {
          chat: {
            starting: {
              instanceId: FIREWORKS_PROVIDER,
              model: FIREWORKS_BRAIN_MODEL,
              options: [{ id: "reasoningEffort", value: "low" }],
            },
            effort: "low",
            alternatives: () =>
              chatLane.goalsAcrossProviders
                ? [other, { provider: "openai-codex", model: "gpt-6.2-sol" }]
                : [other],
          },
        }),
        alternatives: () => [other],
      },
      (id, generation) => ledger.operatorGenerationDriver(id, generation),
      undefined,
      () => ledger.defaultSettings().settings.operator.options,
    );
    const probe = operators.probeGeneration.bind(operators);
    operators.probeGeneration = async (id, generation) => {
      if (outages.has(id)) throw new OperatorUnavailableError("unreachable");
      await probe(id, generation);
    };
    /** Marks what the thread of the chat asks, also once its model has changed. */
    const marked = (operator: OperatorContract) => {
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = async (action, context) => {
        if (beforeDispatch) await beforeDispatch();
        const isOfChat = ledger.taskDispatchForCommand(action.commandId)?.lane === "chat";
        return dispatch(action, isOfChat ? markedAsChat(context) : context);
      };
      return operator;
    };
    const bind = operators.bind.bind(operators);
    operators.bind = async (...of) => marked(await bind(...of));
    const create = operators.create.bind(operators);
    operators.create = async (...of) => {
      const operator = marked(await create(...of));
      const dispatch = operator.dispatch.bind(operator);
      const events = operator.events.bind(operator);
      operator.events = async (signal) => {
        const own = await events(signal);
        return new ReadableStream<OperatorEvent>({
          async start(stream) {
            threads.set(operator.target.threadId, (event) => stream.enqueue(event));
            for await (const event of own) stream.enqueue(event);
            stream.close();
          },
        });
      };
      operator.dispatch = async (action, context) => {
        await mayStartRequest;
        const { kind, commandId } = action;
        if (kind === "question") {
          answers.push(action.answers);
          return { kind: "accepted", commandId };
        }
        if (context?.tools) bound = context.tools;
        const sent = dispatch(action, context);
        if (kind !== "prompt" || !losesReceipts) return sent;
        await sent;
        return { kind: "indeterminate", commandId, reason: "No answer came back" };
      };
      return operator;
    };
    ({ runtime } = await start(ledger, undefined, true, async () => "complete", undefined, {
      operators,
      brainSubagents: coordinator,
      ...(chatLane.goalsAcrossProviders && {
        objectiveBrain: {
          brain: manager,
          model: () => operators.chatModel()!,
          web: () => ({ tools: [], invoke: async () => ({}) }),
        },
      }),
      openAiRealtime: new FakePhoneRealtime(),
      recoveryRetryMs: 50,
      ...extra,
    }));
  }
  await startDaemon();
  onCleanup(async () => {
    messenger.answerHeld();
    await runtime!.close();
    await messenger.close();
    ledger.close();
  });

  /**
   * Every request the model got, the tools it was offered, by name and as they were sent, and what
   * the script made of it.
   */
  const requests: {
    text: string;
    tools: string[];
    sentTools: string;
    toolChoice: unknown;
    /** Whether the thread of the chat asked, and not that of the work or a worker. */
    isChat: boolean;
    got: string;
  }[] = [];
  let script: Step[] = [];
  /**
   * The script is for words that the model has not had yet. They stop what she writes on her own,
   * but its request can be on its way already, and must not take a step of theirs.
   */
  let isForWords = false;
  /** What the thread of the chat does while another works beside it. */
  let chatScript: Step[] = [];
  /** What the workers do, whatever her own thread asks the model meanwhile. */
  let workerScript: Step[] = [];
  model.answer(() => "");
  model.inspect((messages, tools, toolChoice) => {
    const asked = {
      text: JSON.stringify(messages),
      tools: tools.map((t) => t.function.name),
      sentTools: JSON.stringify(tools),
      toolChoice,
      isChat: tools.some((t) => t.function.description?.endsWith(OF_CHAT)),
      got: "a failed request",
    };
    requests.push(asked);
    const { text, isChat } = asked;
    const own = isChat ? chatScript : isOfWorker(asked.tools) ? workerScript : script;
    if (!isOnHerOwn(asked.tools)) isForWords = false;
    const step = isForWords ? undefined : (own.length > 0 ? own : script).shift();
    if (step === "fails") return new Response("Broken", { status: 400 });
    const spoken = typeof step === "object" && "says" in step ? step : undefined;
    const next =
      typeof step === "function" ? step(text) : Array.isArray(step) ? (step as Call) : spoken?.call;
    const [toolCall, toolArguments = {}] = next ?? [];
    const call = toolCall && `${toolCall} ${JSON.stringify(toolArguments)}`;
    asked.got = [spoken?.says, call].filter(Boolean).join(" ") || "Done";
    model.end({
      ...(toolCall && { toolCall, toolArguments: JSON.stringify(toolArguments) }),
      toolCallId: `call_${requests.length}`,
    });
    model.answer(() => spoken?.says ?? (next ? "" : "Done"));
  });

  async function owner(sessionId: string, deviceId?: string, cards: object = CARDS) {
    const source = deviceId ? "android" : "desktop";
    const from = <T extends object>(sent: T) => ({ ...sent, source });
    const events = (id: string) =>
      ledger.replay(sessionId, 0).events.filter(({ taskId }) => taskId === `task-${id}`);
    const clientId = deviceId ? phoneClient(deviceId) : `client-${sessionId}`;
    if (!ledger.operatorGeneration(sessionId))
      ledger.startSessionConnection(sessionId, "openai", source, undefined, deviceId);
    const init = { type: "resume", owner: source, ...cards };
    const { port } = runtime!;
    const socket = await connect(port!, sessionId, init, clientId);
    onCleanup(() => socket.close());
    return {
      socket,
      post: (filename: string, body: string | Uint8Array<ArrayBuffer>) =>
        fetch(`http://127.0.0.1:${port}/v1/sessions/${sessionId}/attachments`, {
          method: "POST",
          headers: {
            "x-client-id": clientId,
            "x-connection-epoch": String(socket.epoch),
            "x-filename": filename,
          },
          body,
        }),
      async upload(filename: string, body: string | Uint8Array<ArrayBuffer>) {
        const response = await this.post(filename, body);
        expect(response.status).toBe(201);
        return ((await response.json()) as { attachment: { id: string } }).attachment.id;
      },
      /** Sends the owner's words while the model follows `calls`, and returns its requests. */
      async say(
        id: string,
        words: string,
        uploads: string[],
        calls: Step[],
        order?: Pick<TaskDispatch, "uploading" | "followedBy">,
      ) {
        const asked = requests.length;
        script = calls;
        isForWords = true;
        const input = task(sessionId, socket.epoch, id, words);
        Object.assign(input.payload, order);
        input.payload.attachmentIds.push(...uploads);
        socket.send(from(input));
        // An earlier request, which a new daemon has taken up again, can end before this one.
        const outcome = () =>
          outcomes(ledger, sessionId).findLast(({ taskId }) => taskId === input.taskId);
        await until(() => outcome() || socket.errors.length > 0);
        isForWords = false;
        expect(socket.errors).toEqual([]);
        expect(outcome()?.type).toBe("TaskCompleted");
        return requests.slice(asked);
      },
      /** Sends the owner's words while she is busy, which then wait their turn. */
      async leave(id: string, words: string, uploads: string[]) {
        const input = task(sessionId, socket.epoch, id, words);
        input.payload.attachmentIds.push(...uploads);
        socket.send(from(input));
        await until(() => events(id).length > 0 || socket.errors.length > 0);
        expect(socket.errors).toEqual([]);
        expect(ledger.taskDispatchForCommand(id)?.state).toBe("queued");
      },
      cancel(id: string, taskId = `task-${id}`) {
        socket.send({
          ...from(command(sessionId, socket.epoch, `cancel-${id}`)),
          type: "TaskCancel",
          taskId,
          payload: {},
        });
      },
      /** The approval card on the owner's screen, once it appears. */
      async card(after?: Card) {
        const pending = () =>
          socket.messages
            .filter(({ type }) => type === "action.approval")
            .map(({ approval }) => approval as Card | null)
            .findLast((approval) => approval?.state === "pending");
        await until(() => {
          const card = pending();
          return !!card && card.approvalId !== after?.approvalId;
        });
        return pending()!;
      },
      approve({ approvalId, taskId }: Card, decision: "approve" | "deny" = "approve") {
        socket.send({
          ...from(command(sessionId, socket.epoch, `${decision}-${approvalId}`)),
          type: "ApprovalRespond",
          taskId,
          payload: { approvalId, decision },
        });
      },
    };
  }
  const stored = () =>
    JSON.stringify([
      ledger.database.query("SELECT * FROM brain_transcript_entries").all(),
      brain.created.map((id) => ledger.subagents.listEvents(id)),
    ]);
  return {
    codex,
    owner,
    get ledger() {
      return ledger;
    },
    get runtime() {
      return runtime!;
    },
    get coordinator() {
      return coordinator;
    },
    outages,
    /** The model's made-up key. Without it nothing can be sent. */
    keyFile,
    /** Turns a conversation into a phone call until the returned function hangs up. */
    async phoneCall(sessionId: string, connectionEpoch: number) {
      await openCall(runtime!, sessionId, connectionEpoch, { sessionChannel: "phone_call" });
      return () =>
        fetch(`http://127.0.0.1:${runtime!.port}/v1/openai/calls`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, connectionEpoch }),
        });
    },
    received: messenger.received,
    attachmentAttempts: messenger.attachmentAttempts,
    /** The harmless plugin tools that a worker used. */
    notes: messenger.calls,
    holdAnswers: messenger.holdAnswers,
    holdShown: messenger.holdShown,
    loseAnswers: messenger.loseAnswers,
    changeEntry: messenger.changeEntry,
    installBrowser: messenger.installBrowser,
    installMail: messenger.installMail,
    changeKey: messenger.changeKey,
    workers,
    /** The threads of the workers that were cleared away. */
    discarded: brain.discarded,
    /** Scripts what the workers that start from now on do with their tools. */
    helpWith: (does: typeof helper) => void (helper = does),
    stored,
    requests,
    /** The model and effort of each request, in the order they came in. */
    askedOf: () => model.requests.map((request) => [request.model, request.reasoningEffort]),
    /** Who asked the model, what was new to them, and what the script made of it, in that order. */
    exchange: () =>
      requests.map(({ text, tools, got }) => {
        const messages = JSON.parse(text) as { role: string }[];
        const news = messages
          .slice(messages.findLastIndex(({ role }) => role === "assistant") + 1)
          .filter(({ role }) => role !== "system");
        return `${isOfWorker(tools) ? "A worker" : "She"} had ${JSON.stringify(news)} and got ${got}`;
      }),
    /** Scripts what the model does next. */
    follow(steps: Step[]) {
      script = steps;
      isForWords = false;
    },
    /** The same for words that she is about to get, whatever she writes on her own until then. */
    followForWords(steps: Step[]) {
      script = steps;
      isForWords = true;
    },
    /** The same for the thread of the chat alone, whatever another thread asks the model meanwhile. */
    followInChat: (steps: Step[]) => void (chatScript = steps),
    /** The same for the workers alone. */
    followInWorkers: (steps: Step[]) => void (workerScript = steps),
    answers,
    /** The thread of a call asks the owner something in the middle of its work, as one of T3 can. */
    askOwner(sessionId: string, question: string) {
      const threadId = currentThread(ledger.database, { sessionId, lane: "work" })!;
      threads.get(threadId)!({
        kind: "question",
        eventId: `question-${threadId}`,
        threadId,
        requestId: "question",
        prompt: question,
        questions: [{ header: "", question, options: [] }],
        verbatim: {},
      });
    },
    loseReceipts: () => void (losesReceipts = true),
    /** Pauses just the next prompt between preparation and its receipt, leaving other lanes free. */
    holdNextDispatch() {
      const paused = Promise.withResolvers<() => void>();
      beforeDispatch = () => {
        beforeDispatch = undefined;
        const release = Promise.withResolvers<void>();
        paused.resolve(release.resolve);
        return release.promise;
      };
      return paused.promise;
    },
    /** Keeps requests from reaching their threads until the returned function runs. */
    holdRequests() {
      const { promise, resolve } = Promise.withResolvers<void>();
      mayStartRequest = promise;
      return () => {
        mayStartRequest = undefined;
        resolve();
      };
    },
    /** Keeps the workers that start from now on from sending until the returned function runs. */
    holdWorkers() {
      const { promise, resolve } = Promise.withResolvers<void>();
      mayStart = promise;
      return () => {
        mayStart = undefined;
        resolve();
      };
    },
    /** Keeps the workers from reporting back once they have sent. */
    holdReports: () => void (mayReport = new Promise(() => {})),
    bound: () => bound!,
    /** Keeps her at work on her next request until the returned function runs. */
    keepBusy: () => model.hold(),
    state: (id: string) => ledger.taskDispatchForCommand(id)?.state,
    async restart(whileDown?: () => void) {
      await runtime!.close();
      ledger.subagents.abandonUnsettled();
      whileDown?.();
      await startDaemon();
    },
    /**
     * Goes on as after a kill: a new daemon has the ledger only as it stood then. What `whileDown`
     * scripts is there before it asks for anything.
     */
    async kill(copy: Uint8Array = ledger.database.serialize(), whileDown?: () => void) {
      const path = join(directory, `killed-${crypto.randomUUID()}.sqlite`);
      writeFileSync(path, copy);
      await runtime!.close();
      ledger.close();
      ledger = openLedger("brain", path);
      workersOf = messenger.workersOn(ledger);
      ledger.subagents.abandonUnsettled();
      whileDown?.();
      await startDaemon();
    },
  };
}

/** Saves the model in Settings, as an app does. */
export async function pick(
  { runtime }: Pick<Awaited<ReturnType<typeof startTypedWork>>, "runtime">,
  model: string,
) {
  const url = `http://127.0.0.1:${runtime.port}/v1/settings/defaults`;
  const { revision, settings } = (await (await fetch(url)).json()) as {
    revision: number;
    settings: VoiceSettings;
  };
  const operator = withBrainChoice(settings.operator, model, undefined);
  const saved = await fetch(url, {
    method: "PATCH",
    body: JSON.stringify({ expectedRevision: revision, settings: { ...settings, operator } }),
  });
  expect(saved.status).toBe(200);
}

/** Deletes the part of the conversation that a device holds, or all of them, as its app does. */
export async function deleteHistory(
  { runtime, ledger }: Pick<Awaited<ReturnType<typeof startTypedWork>>, "runtime" | "ledger">,
  {
    sessionId,
    socket,
    deviceId,
  }: { sessionId: string; socket: Awaited<ReturnType<typeof connect>>; deviceId?: string },
  kind: "session" | "all" = "session",
) {
  const clientId = deviceId ? phoneClient(deviceId) : `client-${sessionId}`;
  const preview = await fetch(`http://127.0.0.1:${runtime.port}/v1/history/deletion-previews`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-client-id": clientId },
    body: JSON.stringify({
      scope: { kind, ...(kind === "session" && { sessionId }) },
    }),
  });
  const { confirmationToken } = await preview.json();
  socket.send({
    ...command(sessionId, socket.epoch, `delete-${sessionId}`),
    ...(deviceId && { source: "android" }),
    ...(kind === "session"
      ? {
          type: "HistoryDeleteSession",
          payload: { targetSessionId: sessionId, confirmationToken },
        }
      : { type: "HistoryDeleteAll", payload: { confirmationToken } }),
  });
  await until(() => !ledger.actionSession(sessionId));
}

/** The open requests that a prompt lists beside its message. */
export const openRequestsIn = (prompt: string) =>
  (prompt.match(/\{"request_id":[^}]*\}/gu) ?? []).map(
    (line) =>
      JSON.parse(line) as {
        request_id: string;
        request: string;
        state: string;
        question?: string;
        question_id?: string;
      },
  );

/** Has the work ask the owner this, and wait for the answer. */
export const asks = (question: string): Call => [askOwnerTool.name, { question }];

/** Passes the message on to the work that asks this, as listed in the prompt. */
export const passesOnTo =
  (question: string) =>
  (text: string): Call => {
    const listed = JSON.parse(text) as { content: string | null | { text?: string }[] }[];
    const words = listed
      .flatMap(({ content }) =>
        Array.isArray(content) ? content.map((part) => part.text ?? "") : [content ?? ""],
      )
      .join("\n");
    const { request_id, question_id } = openRequestsIn(words).findLast(
      (one) => one.question === question,
    )!;
    return [changeRequestTool.name, { request_id, question_id }];
  };

/** The last ended work that a prompt lists. */
export const lastBlock = (request: string) =>
  request.slice(request.lastIndexOf("BEGIN ENDED WORK"));
/** The IDs of the work that she was given in the last block. */
export const given = (request: string) =>
  [...lastBlock(request).matchAll(/\\"id\\":\\"([^\\]+)\\"/gu)].map(([, id]) => id!);
/** Writes to the owner about all of it. */
export const writes =
  (message: string, more: object = {}): Step =>
  (request) => ["write_to_owner", { message, covers: given(request), ...more }];

export const send = (to: string, reference: string): Call => [
  "spawn_agent",
  { task_name: "Send a file", message: to, plugins: ["messenger"], files: [reference] },
];

/** Has a worker send Nora a message with exactly this text, once the owner approves it. */
export const write = (text: string): Call => [
  "spawn_agent",
  { task_name: "Write to Nora", message: `Write ${text}`, plugins: ["messenger"] },
];

/**
 * Waits for the last of her workers until the owner has answered, as what follows the message depends
 * on it. Without this a request ends while the card of its message is still open, or only after the
 * answer to it, whichever comes first. So its end does not say that the message went out.
 */
export const waitsAgain = (request: string): Call => [
  "wait_agent",
  { targets: [[...request.matchAll(/agentId[\\": ]+([\w-]+)/gu)].at(-1)![1]] },
];

/** Coding workers that only note in `jobs` what they were asked to do, and when they are stopped. */
export function codingLane(
  ledger: Ledger,
  jobs: string[],
  read = async (): Promise<CodingWorkerState> => ({ status: "idle", running: false }),
  onEnded?: (sessionId: string) => void,
  answer?: (answers: CodingAnswers) => void,
  host: Partial<CodingWorkerHost> = {},
) {
  const lane = createCodingWorkerLane({
    ledger,
    ...(onEnded && { onEnded }),
    host: {
      binding: async () => ({
        instanceId: "claudeAgent",
        projectId: "fixture-project",
        model: "claude-haiku-5-5",
        namespace: "fixture",
        canSend: true,
      }),
      launch: async () => "thread",
      async send(_thread, text, _id, commit) {
        commit?.();
        jobs.push(text.replace(codingTask(""), ""));
      },
      async answer(_thread, _request, answers, current) {
        if (!current() || !answer) return false;
        answer(answers);
        return true;
      },
      async interrupt(_thread, _id, only) {
        only?.commit();
        jobs.push("stopped");
      },
      read,
      ...host,
    },
  });
  onCleanup(() => lane[Symbol.dispose]());
  void lane.start();
  return lane;
}
