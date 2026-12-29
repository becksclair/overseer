/**
 * A phone call in a real daemon in which the test, or a check of the live settings, decides what the
 * thinking part does next. Nobody speaks, and no model is asked.
 */
import type { startCodexSseFixture } from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { arrival, until } from "../packages/test-support/src/index.ts";

/**
 * GPT-Live as far as a call needs it to hand work over: `voice-rehearsal-preload.ts` has the daemon
 * open its sessions here. The other person says a line, and the voice delegates.
 */
export function startLine() {
  const sockets = new Map<string, Bun.ServerWebSocket<string>>();
  const attached = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const attachmentOf = (id: string) => {
    const waiting = attached.get(id) ?? Promise.withResolvers<void>();
    attached.set(id, waiting);
    return waiting;
  };
  let sessions = 0;
  const server = Bun.serve<string>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      const { pathname } = new URL(request.url);
      const id = /\/sessions\/([^/]+)\/attach$/u.exec(pathname)?.[1];
      if (id)
        return bun.upgrade(request, { data: id }) ? undefined : new Response(null, { status: 426 });
      if (request.method !== "POST" || !pathname.endsWith("/sessions"))
        return new Response(null, { status: 404 });
      return Response.json({
        session: { id: `live_fixture_${++sessions}` },
        transport: { type: "webrtc", sdp: "v=0\r\n" },
      });
    },
    websocket: {
      open(socket) {
        sockets.set(socket.data, socket);
        socket.send(
          JSON.stringify({
            type: "session.started",
            session: { id: socket.data, status: "active" },
          }),
        );
        attachmentOf(socket.data).resolve();
      },
      message() {},
    },
  });
  let at = 0;
  return {
    url: `http://127.0.0.1:${server.port}`,
    async handOver(id: string, said: string) {
      await arrival(attachmentOf(id).promise, `the sideband of ${id}`);
      const send = (event: object) =>
        sockets.get(id)!.send(JSON.stringify({ event_id: crypto.randomUUID(), ...event }));
      at += 5_000;
      send({ type: "session.input_transcript.delta", delta: said, start_ms: at, end_ms: at + 900 });
      send({
        type: "session.delegation.created",
        offset_ms: at + 1_000,
        delegation: { id: `item_${crypto.randomUUID()}`, type: "delegation", target: "client" },
      });
    },
    stop: () => server.stop(true),
  };
}

/** Puts a phone call in a daemon, and returns the id of its voice. */
export async function startCall(options: {
  origin: string;
  controlToken: string;
  sessionId: string;
  direction: "inbound" | "outbound";
  /** What she places the call for. */
  brief?: string | undefined;
  /** The session has had a call before. */
  isNext?: boolean | undefined;
}) {
  const { origin, controlToken, sessionId, direction: callDirection, brief, isNext } = options;
  const authorization = `Bearer ${controlToken}`;
  const Socket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  // It closes with the daemon.
  const socket = new Socket(`${origin.replace("http", "ws")}/v1/control`, {
    headers: { authorization },
  });
  let ended = 0;
  const epoch = Promise.withResolvers<number>();
  const voice = Promise.withResolvers<{ callId: string }>();
  const phoneCall = {
    sessionId,
    sessionChannel: "phone_call",
    callDirection,
    ...(brief && { outboundBrief: brief }),
  };
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        type: isNext ? "resume" : "start",
        provider: "openai",
        owner: "desktop",
        ...phoneCall,
      }),
    ),
  );
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.type === "session") epoch.resolve(message.connectionEpoch);
    // A resumed session first tells of the call before.
    if (message.type === "session.call" && message.call.endedAt === null)
      voice.resolve(message.call);
    if (message.type === "event" && /^Task(Completed|Failed|Cancelled)$/u.test(message.event.type))
      ended += 1;
    if (message.type === "error") epoch.reject(new Error(JSON.stringify(message)));
  });
  const connectionEpoch = await arrival(epoch.promise, "the call session");
  const calls = (method: string, body: object) =>
    fetch(`${origin}/v1/openai/calls`, {
      method,
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch, ...body }),
    });
  const started = await calls("POST", { ...phoneCall, sdp: "v=0\r\n" });
  if (!started.ok) throw new Error(`The call did not start: ${started.status}`);
  const { callId } = await arrival(voice.promise, "the voice of the call");
  return {
    callId,
    /** How many requests of the call have ended. */
    ended: () => ended,
    async hangUp() {
      await calls("DELETE", {});
      socket.close();
    },
  };
}

/** Starts a call and returns what has its thinking part use one tool, and gives back the result. */
export async function scriptedCall(options: {
  origin: string;
  controlToken: string;
  line: ReturnType<typeof startLine>;
  model: ReturnType<typeof startCodexSseFixture>;
  direction: "inbound" | "outbound";
  /** Tells this call from another one of the same direction. */
  name?: string;
  isNext?: boolean;
}) {
  const { line, model, direction } = options;
  const { callId, ended, hangUp } = await startCall({
    ...options,
    sessionId: `fixture-${direction}${options.name ?? ""}`,
  });

  // Each request has the earlier results of the call in front of it too.
  let results = 0;
  /** Has the thinking part begin with a tool, and does not wait for what comes of it. */
  const begin = async (tool: string, args: Record<string, unknown> = {}) => {
    const before = model.requests.length;
    model.callNext(tool, args);
    await line.handOver(callId, `Could you look at ${tool} for me?`);
    await until(() => model.requests.length > before, `the request for ${tool}`);
    return before;
  };
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const over = ended();
    const before = await begin(tool, args);
    const asked = performance.now();
    const answered = await until(
      () =>
        model.requests
          .slice(before)
          // One of its subagents has other tools.
          .findLast(
            ({ toolOutputs, tools }) => toolOutputs.length > results && tools.includes(tool),
          ),
      `${tool} on the ${direction} call`,
    );
    const ms = performance.now() - asked;
    results = answered.toolOutputs.length;
    // Handed over while this one is about to end, the next would go to work that is no longer there.
    await until(() => ended() > over, `the end of the request for ${tool}`);
    return { tools: answered.tools, output: answered.toolOutputs.at(-1)!, ms };
  };
  return Object.assign(call, { begin, ended, hangUp });
}
