import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorEvent,
  OperatorManagerContract,
  OperatorResult,
  OperatorTarget,
} from "@overseer/operator-contract";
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
