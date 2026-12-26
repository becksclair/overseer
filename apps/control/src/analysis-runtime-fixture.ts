import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { FakeSocket } from "@overseer/provider-openai/testing";

export type GatewayOptions = ConstructorParameters<typeof OpenAiLiveGateway>[0];
type Message = Record<string, any>;

const authorization = "Bearer local-token";

/** Admits the desktop client that `openDesktop` connects. */
export const authenticateDesktop = (request: Request) =>
  request.headers.get("authorization") === authorization ? ({ kind: "admin" } as const) : false;

/**
 * A real Live gateway over a scripted provider. Its sessions are named `<name>_1`, `<name>_2` and so
 * on, their sockets open on the next tick, and its turn gaps and reconnects are short. `timing`
 * overrides only the settings it names.
 */
export function liveGateway(name: string, { timing, ...options }: Partial<GatewayOptions> = {}) {
  const sockets: FakeSocket[] = [];
  let sessions = 0;
  const gateway = new OpenAiLiveGateway({
    apiKey: "test-key",
    onFunctionCall: () => {},
    timing: {
      userTurnGapMs: 15,
      assistantTurnGapMs: 15,
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
      ...timing,
    },
    fetch: async () => {
      const id = `${name}_${++sessions}`;
      return Response.json({ session: { id }, transport: { sdp: `v=0\r\ns=${id}\r\n` } });
    },
    socketFactory: async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    ...options,
  });
  return { gateway, sockets };
}

/** Starts a desktop voice session on the control socket and returns the requests its app makes. */
export async function openDesktop(
  server: { port?: number },
  start: { sessionId: string; clientId: string },
  onMessage: (message: Message) => void = () => {},
) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/v1/control`, {
    headers: { Authorization: authorization, "x-client-id": start.clientId },
  } as never);
  const ready = Promise.withResolvers<{ sessionId: string; connectionEpoch: number }>();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as Message;
    if (message.type === "session") {
      ready.resolve({
        sessionId: String(message.sessionId),
        connectionEpoch: Number(message.connectionEpoch),
      });
    }
    onMessage(message);
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  socket.send(
    JSON.stringify({
      type: "start",
      sessionId: start.sessionId,
      provider: "openai",
      owner: "desktop",
    }),
  );
  const { sessionId, connectionEpoch } = await ready.promise;

  const send = (path: string, method: string, body: object) =>
    fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
      method,
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ connectionEpoch, ...body }),
    });
  return {
    socket,
    sessionId,
    connectionEpoch,
    /** Offers a call, or a hot swap of the current one. */
    offerCall: (offer: object = {}) =>
      send("openai/calls", "POST", { sessionId, sdp: "v=0\r\n", ...offer }),
    endCall: (end: object = {}) => send("openai/calls", "DELETE", { sessionId, ...end }),
    setAnalysis: (mode: { active: boolean; forget?: boolean }) =>
      send(`sessions/${encodeURIComponent(sessionId)}/analysis-mode`, "POST", mode),
  };
}
