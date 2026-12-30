import { onTestFinished } from "bun:test";
import type { VoiceLocale } from "@overseer/protocol";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { FakeSocket } from "@overseer/provider-openai/testing";
import { roundTrip, until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { enrollPhone, startSession } from "./main-conversation-fixture.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { FakeOperator, managerFor } from "./runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";

export const NUMBER = "+34912345678";
const SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

/** How OpenAI turns down a voice session, or a judge. */
export const REFUSALS = {
  credit: () =>
    Response.json(
      { error: { code: "insufficient_quota", type: "insufficient_quota" } },
      { status: 429 },
    ),
  key: () =>
    Response.json(
      { error: { code: "invalid_api_key", message: "Incorrect API key" } },
      { status: 401 },
    ),
  outage: () => Response.json({ error: { message: "The server had an error" } }, { status: 503 }),
  unreachable: () => {
    throw new TypeError("fetch failed");
  },
};
export type Refusal = keyof typeof REFUSALS;

/** The whole daemon side of the phone line, with a voice service that can turn calls down. */
export async function voiceLine({ locale = "en" }: { locale?: VoiceLocale } = {}) {
  const cleanups: Array<() => unknown> = [];
  onTestFinished(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });
  const service = {
    refusal: undefined as Refusal | undefined,
    /** Holds the next answer back. */
    hold: undefined as Promise<void> | undefined,
    asked: 0,
    sidebands: [] as FakeSocket[],
  };
  const ledger = new Ledger(":memory:");
  cleanups.push(() => ledger.close());
  ledger.operatorDriver = "brain";
  enrollPhone(ledger, "line");
  startSession(ledger, "owner");

  const bridge = new PhoneLineControlBridge();
  bridge.setAuthorizedDeviceId("line");
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall: () => {},
    fetch: Object.assign(async () => {
      service.asked++;
      await service.hold;
      if (service.refusal) return REFUSALS[service.refusal]();
      return Response.json({
        session: { id: `live_${service.asked}` },
        transport: { sdp: "v=0\r\n" },
      });
    }, fetch) as typeof fetch,
    socketFactory: async () => {
      const sideband = new FakeSocket();
      service.sidebands.push(sideband);
      setImmediate(() => sideband.onopen?.());
      return sideband;
    },
  });
  const clock = { ahead: 0 };
  const errands = new OutboundErrandOrchestrator({
    phoneLineControl: bridge,
    store: ledger.phoneErrands,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    asyncScrubber: async (text) => text,
    ownerLocale: () => locale,
    schedulerIntervalMs: 0,
    now: () => new Date(Date.now() + clock.ahead),
  });
  const runtime = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: managerFor(new FakeOperator()),
    openAiRealtime: gateway,
    phoneLineControl: bridge,
    outboundErrands: errands,
    authenticate: () => ({ kind: "device", deviceId: "line" }),
  });
  cleanups.push(
    () => runtime.close(),
    () => errands.close(),
  );

  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer fixture",
    "x-client-id": "android:line",
  };
  const post = (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const phone = await connectPhone();

  /** The phone keeps its stream open and carries out what it is told. */
  async function connectPhone() {
    const commands: Array<{ type: string; callId?: string }> = [];
    const settings: Array<Record<string, unknown>> = [];
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    const stream = await fetch(`http://127.0.0.1:${runtime.port}/v1/phone-line/commands/stream`, {
      headers,
      signal: abort.signal,
    });
    void (async () => {
      let rest = "";
      const decoder = new TextDecoder();
      for await (const chunk of stream.body!) {
        rest += decoder.decode(chunk, { stream: true });
        for (let end; (end = rest.indexOf("\n\n")) >= 0; rest = rest.slice(end + 2)) {
          const data = /^data: ?(.*)$/m.exec(rest.slice(0, end))?.[1];
          const event = /^event: ?(.*)$/m.exec(rest.slice(0, end))?.[1];
          if (!data) continue;
          const value = JSON.parse(data);
          if (event === "settings_updated") settings.push(value);
          if (event !== "command") continue;
          if (value.type !== "ping") commands.push(value);
          const { commandId } = value;
          void post("/v1/phone-line/commands/ack", {
            commandId,
            ok: true,
            timestamp: new Date().toISOString(),
          });
        }
      }
    })().catch(() => undefined);
    await until(() => bridge.snapshot().connected, "the phone's stream");
    return { commands, settings };
  }

  let sequence = 0;
  /** What the phone says of its cellular call. */
  const cellular = async (
    state: "ringing" | "dialing" | "active" | "ended" | "idle",
    direction: "inbound" | "outbound" = "outbound",
  ) => {
    const response = await post("/v1/phone-line/call-state", {
      callId: "cell-1",
      state,
      direction,
      callerNumber: NUMBER,
      hasDialerRole: true,
      usbHeadsetConnected: false,
      sequence: ++sequence,
      timestamp: new Date().toISOString(),
    });
    if (!response.ok) throw new Error(`${state}: ${await response.text()}`);
  };

  let sessions = 0;
  /** The phone asks for the voice once somebody has picked up. */
  const connectVoice = async (direction: "inbound" | "outbound" = "outbound") => {
    const about = { sessionChannel: "phone_call", callerNumber: NUMBER, callDirection: direction };
    const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers,
    } as never);
    const messages: Array<Record<string, any>> = [];
    socket.addEventListener("message", ({ data }) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    cleanups.push(() => socket.close());
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: `phone-line-native-${++sessions}`,
        provider: "openai",
        owner: "android",
        nativePhoneCallId: "cell-1",
        ...about,
      }),
    );
    const { sessionId, connectionEpoch } = await until(
      () => messages.find(({ type }) => type === "session"),
      "the session",
    );
    const response = await post("/v1/openai/calls", {
      sessionId,
      connectionEpoch,
      sdp: SDP,
      ...about,
    });
    const answer = (await response.json()) as Record<string, any>;
    return { status: response.status, answer, sessionId, socket, settled: () => roundTrip(socket) };
  };

  return {
    service,
    ledger,
    bridge,
    errands,
    runtime,
    clock,
    phone,
    cellular,
    connectVoice,
    async placeErrand() {
      const placed = await errands.executeOutboundErrand("owner", {
        goal: "Book a table for two",
        venueName: "Bar Alba",
        phoneNumber: NUMBER,
      });
      return { ...placed, now: () => errands.getErrand(placed.errandId) };
    },
    inbox: () =>
      ledger.phoneErrands
        .listInboxItems({ nowIso: new Date(Date.now() + clock.ahead).toISOString() })
        .map(({ title, summary, priority }) => ({ title, summary, priority })),
  };
}
