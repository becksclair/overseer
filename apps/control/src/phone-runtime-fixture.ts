import type {
  AskedBy,
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorResult,
  OperatorTarget,
  OperatorAvailability,
  OperatorCatalog,
  OperatorManagerContract,
  OperatorModelSelection,
  OperatorThreadMode,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import { z } from "zod";
import { createOperatorRuntime, type OperatorRuntimeOptions } from "./runtime.ts";
import { Ledger } from "./ledger.ts";
import { until } from "@overseer/test-support";

export class RecordingOperator implements OperatorContract {
  readonly actions: OperatorAction[] = [];
  readonly contexts: Array<OperatorDispatchContext | undefined> = [];

  constructor(readonly target: OperatorTarget) {}

  async dispatch(
    action: OperatorAction,
    context?: OperatorDispatchContext,
  ): Promise<OperatorResult> {
    this.actions.push(action);
    this.contexts.push(context);
    return { kind: "accepted", commandId: action.commandId };
  }

  async reconcile(_commandId: string): Promise<OperatorResult | undefined> {
    return undefined;
  }

  async events(
    _signal?: AbortSignal,
    _options?: { resume?: boolean },
  ): Promise<AsyncIterable<OperatorEvent>> {
    return (async function* () {})();
  }
}

export class RecordingOperatorManager implements OperatorManagerContract {
  readonly created: Array<{
    voiceSessionId: string;
    threadGeneration: number;
    model: OperatorModelSelection;
    runtimeMode: OperatorThreadMode;
    options?: Partial<AskedBy>;
  }> = [];
  readonly operators: RecordingOperator[] = [];

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
    options?: Partial<AskedBy>,
  ): Promise<OperatorContract> {
    this.created.push({
      voiceSessionId,
      threadGeneration,
      model,
      runtimeMode,
      ...(options ? { options } : {}),
    });
    const target: OperatorTarget = {
      projectId: BRAIN_PROJECT_ID,
      threadId: `${voiceSessionId}/${threadGeneration}`,
      model,
    };
    const operator = new RecordingOperator(target);
    this.operators.push(operator);
    return operator;
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    return (
      this.operators.find((operator) => operator.target.threadId === target.threadId) ??
      new RecordingOperator(target)
    );
  }

  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }

  async discard(): Promise<void> {}

  settleWhenIdle(): void {}

  async catalog(): Promise<OperatorCatalog> {
    return { providers: [] };
  }

  availability(): OperatorAvailability {
    return { status: "available" };
  }

  async probe(): Promise<void> {}

  async close(): Promise<void> {}
}

export class ControlSocket {
  readonly messages: Array<Record<string, unknown>> = [];
  readonly #socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      this.messages.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    });
  }

  static async open(url: string): Promise<ControlSocket> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("control socket error")), {
        once: true,
      });
    });
    return new ControlSocket(socket);
  }

  send(message: unknown): void {
    this.#socket.send(JSON.stringify(message));
  }

  async start(
    sessionId: string,
    extra?: {
      /** For a session that the daemon has already. */
      type?: "resume";
      afterSequence?: number;
      sessionChannel?: "standard" | "phone_call";
      callerNumber?: string | null;
      callDirection?: "inbound" | "outbound";
    },
  ): Promise<number> {
    this.send({ type: "start", sessionId, provider: "openai", owner: "desktop", ...extra });
    await until(
      () => this.messages.some((message) => message.type === "session"),
      `session start ${sessionId}`,
    );
    const session = this.messages.find((message) => message.type === "session");
    if (typeof session?.connectionEpoch !== "number")
      throw new Error(`Missing connection epoch for ${sessionId}`);
    return session.connectionEpoch;
  }

  close(): void {
    this.#socket.close();
  }
}

type Realtime = NonNullable<OperatorRuntimeOptions["openAiRealtime"]>;

/** Only what every phone suite needs: a suite that wants an optional hook adds it in a subclass. */
export class FakePhoneRealtime implements Realtime {
  readonly created: Array<Parameters<Realtime["createCall"]>[0]> = [];
  readonly outputs: Array<Parameters<Realtime["sendFunctionOutput"]>[0]> = [];
  readonly delivered: Array<Parameters<NonNullable<Realtime["deliverVisualAnswer"]>>[0]> = [];
  readonly backgrounds: Array<Parameters<NonNullable<Realtime["addBackground"]>>[0]> = [];

  readonly readings: Array<Parameters<NonNullable<Realtime["giveReading"]>>[0]> = [];

  readonly active = new Set<string>();
  finishPhoneSpeech?: Realtime["finishPhoneSpeech"];
  hangUpFailed?: Realtime["hangUpFailed"];
  phoneRequest?: Realtime["phoneRequest"];
  analysisModeCalls = 0;

  setAnalysisMode(): boolean {
    this.analysisModeCalls += 1;
    return true;
  }

  async createCall(input: Parameters<Realtime["createCall"]>[0]) {
    this.created.push(input);
    this.active.add(input.voiceSessionId);
    return { answerSdp: "v=0\r\nanswer", providerSessionId: `rtc_${input.voiceSessionId}` };
  }

  async waitUntilConnected(_input: Parameters<Realtime["waitUntilConnected"]>[0]): Promise<void> {}

  isCallActive(input: Parameters<NonNullable<Realtime["isCallActive"]>>[0]): boolean {
    return (
      this.active.has(input.voiceSessionId) &&
      input.providerSessionId === `rtc_${input.voiceSessionId}`
    );
  }

  async sendFunctionOutput(input: Parameters<Realtime["sendFunctionOutput"]>[0]): Promise<void> {
    this.outputs.push(input);
  }

  giveReading(input: Parameters<NonNullable<Realtime["giveReading"]>>[0]): boolean {
    this.readings.push(input);
    return true;
  }

  closeCall(voiceSessionId: string): void {
    this.active.delete(voiceSessionId);
  }

  #callClosed: Parameters<NonNullable<Realtime["setCallClosedObserver"]>>[0];

  setCallClosedObserver(
    observer: Parameters<NonNullable<Realtime["setCallClosedObserver"]>>[0],
  ): void {
    this.#callClosed = observer;
  }

  /** The provider ends the call, and nobody hangs up. */
  endLine(voiceSessionId: string): void {
    this.active.delete(voiceSessionId);
    this.#callClosed?.(voiceSessionId, `rtc_${voiceSessionId}`);
  }

  closeAll(): void {
    this.active.clear();
  }

  deliverVisualAnswer(input: Parameters<NonNullable<Realtime["deliverVisualAnswer"]>>[0]): boolean {
    this.delivered.push(input);
    return true;
  }

  addBackground(input: Parameters<NonNullable<Realtime["addBackground"]>>[0]): void {
    this.backgrounds.push(input);
  }
}

/** Each connection of a call has an ID of its own, as with the service. */
export class FakePhoneLines extends FakePhoneRealtime {
  /** `namesSession`: the ID begins with the session, for calls in more than one of them. */
  constructor(private readonly options: { namesSession?: boolean } = {}) {
    super();
  }

  override async createCall(input: Parameters<FakePhoneRealtime["createCall"]>[0]) {
    await super.createCall(input);
    return { answerSdp: "v=0\r\nanswer", providerSessionId: this.#name(input) };
  }

  override isCallActive(input: Parameters<FakePhoneRealtime["isCallActive"]>[0]) {
    return this.active.has(input.voiceSessionId) && input.providerSessionId === this.#name(input);
  }

  #name({ voiceSessionId }: { voiceSessionId: string }) {
    const lines = this.created.filter((one) => one.voiceSessionId === voiceSessionId);
    return `${this.options.namesSession ? voiceSessionId : "line"}-${lines.length}`;
  }
}

export async function openCall(
  runtime: Awaited<ReturnType<typeof createOperatorRuntime>>,
  sessionId: string,
  connectionEpoch: number,
  extra?: {
    sessionChannel?: "standard" | "phone_call";
    callerNumber?: string | null;
    callDirection?: "inbound" | "outbound";
    outboundBrief?: string;
    desktopAttemptId?: string;
    voiceCallId?: string;
  },
  clientId?: string,
): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${runtime.port!}/v1/openai/calls`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(clientId !== undefined && { "x-client-id": clientId }),
    },
    body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n", ...extra }),
  });
  if (!response.ok)
    throw new Error(`OpenAI call failed (${response.status}): ${await response.text()}`);
}

export function toolDefinition(name: string) {
  return {
    name,
    description: `Fixture tool ${name}`,
    inputSchema: z.strictObject({}),
  };
}

export function choosePersona(ledger: Ledger, persona_id: string) {
  const { revision, settings } = ledger.defaultSettings();
  ledger.updateDefaultSettings(revision, { ...settings, persona_id });
}

export async function putPhoneLineSettings(
  runtime: Awaited<ReturnType<typeof createOperatorRuntime>>,
  overrides: Record<string, unknown>,
): Promise<void> {
  const currentRes = await fetch(`http://127.0.0.1:${runtime.port!}/v1/settings/phone-line`);
  if (!currentRes.ok) {
    throw new Error(`GET /v1/settings/phone-line failed: ${currentRes.status}`);
  }
  const current = (await currentRes.json()) as Record<string, unknown>;
  const { revision, hasOwnerPassphrase: _ignored, updatedAt: _updatedAt, ...rest } = current;
  const putRes = await fetch(`http://127.0.0.1:${runtime.port!}/v1/settings/phone-line`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...rest,
      expectedRevision: revision,
      ...overrides,
    }),
  });
  if (!putRes.ok) {
    throw new Error(
      `PUT /v1/settings/phone-line failed (${putRes.status}): ${await putRes.text()}`,
    );
  }
}

export async function settledTurn(
  ledger: Ledger,
  sessionId: string,
  turn: {
    providerSessionId: string;
    role: "user" | "assistant";
    startMs: number;
  },
) {
  const turnId = `voice:${turn.providerSessionId}:${turn.role}:${turn.startMs}`;
  await until(() => ledger.hasEvent(turnId), `turn ${turnId}`);
  const event = ledger
    .replay(sessionId, 0)
    .events.find((candidate) => candidate.eventId === turnId);
  if (!event) throw new Error(`Missing persisted turn ${turnId}`);
  return event;
}

export function toolNames(binding: OperatorToolBinding): string[] {
  return binding.tools.map((tool) => tool.name);
}

export const SKYPHONE_SKILLS = [
  "anti-spam-scam-defense",
  "booking-etiquette",
  "courier-verification",
  "outbound-errand-execution",
  "retail-parts-calls",
] as const;
