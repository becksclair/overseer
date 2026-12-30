import { onTestFinished } from "bun:test";
import type {
  PhoneErrandPolicy,
  PhoneLineCallEnd,
  VoiceLocale,
  VoiceTrouble,
} from "@overseer/protocol";
import {
  createOpenAiCheck,
  type ErrandJudge,
  OpenAiLiveGateway,
  type PhoneMenuJudge,
} from "@overseer/provider-openai";
import { FakeSocket } from "@overseer/provider-openai/testing";
import { roundTrip, until } from "@overseer/test-support";
import { CallPhones } from "./call-phones.ts";
import { Ledger } from "./ledger.ts";
import { enrollPhone, startSession } from "./main-conversation-fixture.ts";
import { OpenAiChecks } from "./openai-checks.ts";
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

type Setup = {
  locale?: VoiceLocale;
  /** The phone is the owner's own instead of the line's. */
  isCompanion?: boolean;
  /** Something asks OpenAI before the line is up. */
  isAskedEarly?: boolean;
  /** What an earlier run of the daemon noticed. */
  known?: VoiceTrouble;
  /** It ended before it could tell the owner. */
  isUntold?: boolean;
  refusal?: Refusal;
  /** Holds the answers back from the start. */
  hold?: Promise<void>;
  /** Reads how a call of an errand ended. */
  judge?: ErrandJudge;
  /** Reads the phone menus that she meets. */
  judgePhoneMenu?: PhoneMenuJudge;
  /** How long a call waits for a phone that is off. */
  wakeWaitMs?: number;
  /** What the phone calls a call as soon as it takes the order to place it. */
  dialedAs?: string;
};

/** The whole daemon side of the phone line, with a voice service that can turn calls down. */
export async function voiceLine({
  locale = "en",
  isCompanion,
  isAskedEarly,
  known,
  isUntold,
  refusal,
  hold,
  judge: judgeErrand,
  judgePhoneMenu,
  wakeWaitMs,
  dialedAs,
}: Setup = {}) {
  const cleanups: Array<() => unknown> = [];
  onTestFinished(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });
  const service = {
    refusal,
    /** Holds the next answer back. */
    hold,
    /** Requests for a voice. */
    asked: 0,
    /** Requests that only ask whether there could be one. */
    checked: 0,
    asking: undefined as Promise<void> | undefined,
    sidebands: [] as FakeSocket[],
    /** Happens as soon as the daemon asks by itself. */
    onCheck: undefined as (() => void) | undefined,
  };
  const ledger = new Ledger(":memory:");
  cleanups.push(() => ledger.close());
  ledger.operatorDriver = "brain";
  enrollPhone(ledger, "line");
  startSession(ledger, "owner");
  ledger.database.run(
    "UPDATE session_persona_snapshots SET snapshot_json = json_set(snapshot_json, '$.language', ?)",
    [locale],
  );

  const clock = { ahead: 0 };
  const openAi = async (body: () => unknown) => {
    await service.hold;
    return service.refusal ? REFUSALS[service.refusal]() : Response.json(body());
  };
  if (known) {
    const earlier = new OpenAiChecks({
      log: () => {},
      database: ledger.database,
      ask: async () => {},
    });
    earlier.failed(known);
    if (!isUntold) earlier.told = known;
  }
  const checks: OpenAiChecks = new OpenAiChecks({
    log: () => {},
    database: ledger.database,
    ask: () => {
      service.onCheck?.();
      return (service.asking = ask());
    },
    now: () => performance.now() + clock.ahead,
  });
  const ask = createOpenAiCheck({
    apiKey: "fixture",
    fetch: checks.wrap(
      Object.assign(() => {
        service.checked++;
        return openAi(() => ({}));
      }, fetch) as typeof fetch,
    ),
  });
  if (isAskedEarly) await ask().catch(() => undefined);
  if (isCompanion)
    ledger.database.run("UPDATE phone_line_settings SET outbound_companion_device_id = 'line'");
  const bridge = new PhoneLineControlBridge({
    authorizedDeviceId: isCompanion ? "other" : "line",
    wakeWaitMs,
  });
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall: () => {},
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    ...(judgePhoneMenu && { judgePhoneMenu }),
    onKeysNotTaken: ({ voiceSessionId, tries }) => errands.keysNotTaken(voiceSessionId, tries),
    fetch: checks.wrap(
      Object.assign(() => {
        service.asked++;
        return openAi(() => ({
          session: { id: `live_${service.asked}` },
          transport: { sdp: "v=0\r\n" },
        }));
      }, fetch) as typeof fetch,
      { isSession: true },
    ),
    socketFactory: async () => {
      const sideband = new FakeSocket();
      service.sidebands.push(sideband);
      setImmediate(() => sideband.onopen?.());
      return sideband;
    },
  });
  const phones = new CallPhones(ledger, bridge, () => false);
  const errands = new OutboundErrandOrchestrator({
    phoneLineControl: bridge,
    callPhones: phones,
    ...(judgeErrand && { judgeErrand }),
    store: ledger.phoneErrands,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    asyncScrubber: async (text) => text,
    ownerLocale: () => locale,
    openAiChecks: checks,
    schedulerIntervalMs: 0,
    now: () => new Date(Date.now() + clock.ahead),
  });
  const runtime: Awaited<ReturnType<typeof createOperatorRuntime>> = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: managerFor(new FakeOperator()),
    openAiRealtime: gateway,
    phoneLineControl: bridge,
    phoneCallControl: bridge.asPhoneCallControlAdapter(),
    outboundErrands: errands,
    openAiChecks: checks,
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
  const post = (path: string, body: unknown, method = "POST") =>
    fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });
  const phone = await connectPhone();
  // What a test changes is not for the request that the daemon starts with.
  if (!hold) await service.asking?.catch(() => undefined);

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
            ...(value.type === "place_call" && { callId: dialedAs }),
            timestamp: new Date().toISOString(),
          }).catch(() => undefined);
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
    {
      callId = "cell-1",
      callerNumber = NUMBER,
      callEnd,
    }: { callId?: string; callerNumber?: string | null; callEnd?: PhoneLineCallEnd } = {},
  ) => {
    const response = await post("/v1/phone-line/call-state", {
      callId,
      state,
      direction,
      callerNumber,
      callEnd,
      hasDialerRole: true,
      usbHeadsetConnected: false,
      sequence: ++sequence,
      timestamp: new Date().toISOString(),
    });
    if (!response.ok) throw new Error(`${state}: ${await response.text()}`);
  };

  let sessions = 0;
  /** The phone asks for the voice once somebody has picked up. An old app does not name the call. */
  const connectVoice = async (
    direction: "inbound" | "outbound" = "outbound",
    nativePhoneCallId: string | undefined = "cell-1",
  ) => {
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
        nativePhoneCallId: nativePhoneCallId || undefined,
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
    let spokenUntil = 0;
    return {
      status: response.status,
      answer,
      sessionId,
      socket,
      settled: () => roundTrip(socket),
      /** Somebody says something on the call, as the voice service writes it down. */
      said(who: "they" | "she", text: string) {
        const start_ms = spokenUntil;
        spokenUntil += 1_000;
        service.sidebands.at(-1)!.emit({
          type: `session.${who === "they" ? "input" : "output"}_transcript.delta`,
          event_id: `said-${start_ms}`,
          delta: text,
          start_ms,
          end_ms: spokenUntil,
        });
      },
      press: (digits: string) =>
        runtime.invokePhoneCallTool({ sessionId, name: "send_dtmf", arguments: { digits } }),
      /** The phone takes the voice down, as it does once its line is down. */
      async leave() {
        const left = await post("/v1/openai/calls", { sessionId, connectionEpoch }, "DELETE");
        if (!left.ok) throw new Error(await left.text());
      },
    };
  };

  return {
    service,
    ledger,
    bridge,
    gateway,
    errands,
    phones,
    runtime,
    checks,
    /** Something else asks OpenAI, such as a judge in a typed chat. */
    judge: () => ask().catch(() => undefined),
    clock,
    phone,
    cellular,
    connectVoice,
    async placeErrand(policy?: PhoneErrandPolicy) {
      const placed = await errands.executeOutboundErrand("owner", {
        policy,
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
