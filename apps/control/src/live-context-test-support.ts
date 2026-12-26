import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorEvent,
  OperatorManagerContract,
  OperatorResult,
  OperatorTarget,
} from "@overseer/operator-contract";
import type { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

export class IdleOperatorManager implements OperatorManagerContract {
  async catalog(): Promise<OperatorCatalog> {
    return { providers: [] };
  }
  async create(sessionId: string, generation: number): Promise<OperatorContract> {
    const target: OperatorTarget = {
      projectId: "overseer:brain",
      threadId: `${sessionId}/${generation}`,
      model: { instanceId: "brain", model: "test", options: [] },
    };
    return {
      target,
      async events() {
        return (async function* (): AsyncIterable<OperatorEvent> {})();
      },
      async dispatch(action: OperatorAction): Promise<OperatorResult> {
        return { kind: "accepted", commandId: action.commandId };
      },
      async reconcile() {
        return undefined;
      },
    };
  }
  async bind(target: OperatorTarget): Promise<OperatorContract> {
    return this.create(target.threadId, 1);
  }
  async settleWhenIdle(): Promise<void> {}
  async discard(): Promise<void> {}
  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }
  availability(): { status: "available" } | { status: "unavailable"; reason: "unreachable" } {
    return { status: "unavailable", reason: "unreachable" };
  }
}

export async function openSocket(
  port: number,
  init: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options?: Bun.WebSocketOptions,
  ) => WebSocket;
  const ws = new Socket(
    `ws://127.0.0.1:${port}/v1/control`,
    typeof init.clientId === "string"
      ? { headers: { "X-Client-Id": init.clientId, ...headers } }
      : undefined,
  );
  const queue: Record<string, unknown>[] = [];
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
    messages.push(parsed);
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed")), { once: true });
  });
  ws.send(JSON.stringify(init));
  const next = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift()!)
      : new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve));
  let session: Record<string, unknown>;
  for (;;) {
    const msg = await next();
    if (msg.type === "session") {
      session = msg;
      break;
    }
  }
  return {
    socket: ws,
    epoch: session.connectionEpoch as number,
    /** Everything received so far, in order. */
    messages,
    send: (message: object) => ws.send(JSON.stringify(message)),
    close: () => ws.close(),
  };
}

type Options = Parameters<typeof createOperatorRuntime>[0];
type Gateway = NonNullable<Options["openAiRealtime"]>;
export type LiveCallOptions = Partial<Pick<Gateway, "createCall" | "addBackground">> & {
  /** What a search of long-term memory gives. */
  recallBackground?: NonNullable<Options["hindsight"]>["recallBackground"];
  onError?: (error: unknown) => void;
};
/** A daemon over the ledger with a desktop in the session, and a voice that is made up. */
export async function liveCalls(
  ledger: Ledger,
  sessionId: string,
  { onError, recallBackground, ...gateway }: LiveCallOptions = {},
) {
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    onError,
    ...(recallBackground && {
      hindsight: {
        bind: () => ({
          tools: [],
          invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
        }),
        spoke() {},
        recallBackground,
      },
    }),
    openAiRealtime: {
      createCall: async () => ({ answerSdp: "v=0\r\nanswer", providerSessionId: "live-leg" }),
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      addBackground() {},
      ...gateway,
    },
  });
  const desktop = await openSocket(runtime.port!, {
    type: "resume",
    afterSequence: 0,
    sessionId,
    provider: "openai",
    owner: "desktop",
  });
  const request = (method: string, body: object) =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch: desktop.epoch, ...body }),
    });
  return {
    runtime,
    desktop,
    start: (offer: { analysisSwap?: "enter" | "exit" } = {}) =>
      request("POST", { sdp: "v=0\r\n", ...offer }),
    end: (reason?: string) => request("DELETE", { ...(reason && { reason }) }),
    close: () => runtime.close(),
  };
}
