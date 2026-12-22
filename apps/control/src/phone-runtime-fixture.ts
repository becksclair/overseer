import type {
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
import type { TrustTier } from "@overseer/protocol";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import { z } from "zod";
import { createOperatorRuntime } from "./runtime.ts";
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
    options?: { trustTier?: TrustTier };
  }> = [];
  readonly operators: RecordingOperator[] = [];

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
    options?: { trustTier?: TrustTier },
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

  close(): void {
    this.#socket.close();
  }
}

export function toolDefinition(name: string) {
  return {
    name,
    description: `Fixture tool ${name}`,
    inputSchema: z.strictObject({}),
  };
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
