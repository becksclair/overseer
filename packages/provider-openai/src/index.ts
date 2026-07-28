import {
  DEFAULT_VOICE_SETTINGS,
  type VoiceAudioSettings,
  type VoiceSettings,
} from "@overseer/protocol";

export type OpenAiRealtimeEvent = {
  type: string;
  event_id?: string;
  [key: string]: unknown;
};

export type BargeInController = {
  cancelResponse: () => OpenAiRealtimeEvent;
  clearOutputBuffer: () => OpenAiRealtimeEvent;
};

/** Events sent on the OpenAI Realtime data channel when the operator interrupts audio. */
export function createBargeInController(): BargeInController {
  return {
    cancelResponse: () => ({ type: "response.cancel" }),
    clearOutputBuffer: () => ({ type: "output_audio_buffer.clear" }),
  };
}

export function parseRealtimeEvent(data: string): OpenAiRealtimeEvent | undefined {
  try {
    const value = JSON.parse(data) as unknown;
    if (
      !value ||
      typeof value !== "object" ||
      typeof (value as { type?: unknown }).type !== "string"
    )
      return undefined;
    return value as OpenAiRealtimeEvent;
  } catch {
    return undefined;
  }
}

export function sidebandUrl(callId: string): string {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(callId)) throw new Error("Invalid Realtime call ID");
  return `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`;
}

export async function mintClientSecret(
  apiKey: string,
  signal?: AbortSignal,
): Promise<{ value: string; expiresAt?: number }> {
  const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      session: {
        type: "realtime",
        model: DEFAULT_VOICE_SETTINGS.realtime.model,
        output_modalities: ["audio"],
        audio: { output: { voice: "marin" } },
      },
    }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as { value?: string; expires_at?: number };
  if (!response.ok || !body.value)
    throw new Error(`OpenAI client secret request failed with HTTP ${response.status}`);
  return { value: body.value, expiresAt: body.expires_at };
}

export const REALTIME_INSTRUCTIONS =
  "You are Overseer's low-latency voice presence. Converse naturally. For work requiring tools, project inspection, mutation, approval, or durable execution, call delegate_to_operator with a concise self-contained instruction. While delegated work is actively underway, use steer_operator only for an explicit user clarification that should affect that same work; do not use it to start new work. When the user explicitly asks to cancel the active delegated operator task, call cancel_operator_task. Do not interpret a speech interruption as task cancellation. Never claim delegated work completed or cancelled until its tool output says so.";

/** Maximum model-visible text accepted for an in-flight delegation steer. */
export const MAX_STEER_INSTRUCTION_CHARS = 2_000;

export const REALTIME_TOOLS = [
  {
    type: "function",
    name: "delegate_to_operator",
    description:
      "Delegate consequential or tool-using work to Overseer's durable OpenCode operator.",
    parameters: {
      type: "object",
      properties: { instruction: { type: "string" } },
      required: ["instruction"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "cancel_operator_task",
    description:
      "Cancel the currently active delegated operator task after the user explicitly asks to cancel it.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "steer_operator",
    description:
      "Apply a concise user clarification to the currently active delegated operator work without starting a new task.",
    parameters: {
      type: "object",
      properties: {
        instruction: { type: "string", minLength: 1, maxLength: MAX_STEER_INSTRUCTION_CHARS },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
  },
] as const;

type Socket = {
  readyState?: number;
  send(data: string): void;
  close(): void;
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (error: unknown) => void;
  onclose?: () => void;
  on?: (event: string, listener: (...args: any[]) => void) => void;
};
type SocketFactory = (
  url: string,
  options?: { headers?: Record<string, string> },
) => Socket | Promise<Socket>;
type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type FunctionCall = {
  voiceSessionId: string;
  providerSessionId: string;
  providerCallId: string;
  name: "delegate_to_operator" | "cancel_operator_task" | "steer_operator";
  instruction?: string;
};
export type GatewayOptions = {
  apiKey: string;
  onFunctionCall: (call: FunctionCall) => void | Promise<void>;
  onError?: (error: unknown) => void;
  fetch?: Fetcher;
  socketFactory?: SocketFactory;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
};

const idPattern = /^[A-Za-z0-9_-]{1,256}$/;
const defaultSocketFactory: SocketFactory = async (url, options) => {
  // Prefer the explicit ws production dependency; Bun's native implementation is a fallback.
  try {
    const load = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<any>;
    const module = await load("ws");
    const Ws = (module as any).default ?? (module as any).WebSocket;
    return new Ws(url, options?.headers ? { headers: options.headers } : undefined);
  } catch {
    const Ws = (globalThis as any).WebSocket;
    if (Ws) return new Ws(url, options?.headers ? { headers: options.headers } : undefined);
    throw new Error("WebSocket runtime unavailable");
  }
};

type ActiveCall = {
  voiceSessionId: string;
  providerSessionId: string;
  socket?: Socket;
  connected: boolean;
  closed: boolean;
  seen: Set<string>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnectAttempt: number;
  settingsUpdate?: {
    eventId: string;
    audio: VoiceAudioSettings;
    lastSocket?: Socket;
    resolve(): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  };
};

export class OpenAiRealtimeGateway {
  private readonly opts: GatewayOptions;
  private readonly calls = new Map<string, ActiveCall>();
  constructor(options: GatewayOptions) {
    if (!options.apiKey) throw new Error("OpenAI API key is required");
    this.opts = options;
  }

  async createCall(input: {
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
  }): Promise<{ answerSdp: string; providerSessionId: string }> {
    if (!input.voiceSessionId || typeof input.voiceSessionId !== "string")
      throw new Error("Invalid voice session ID");
    if (typeof input.sdp !== "string" || !input.sdp.startsWith("v=0"))
      throw new Error("Invalid SDP offer");
    if (this.calls.has(input.voiceSessionId))
      throw new Error("voice session already has an active call");
    const body = new FormData();
    body.set("sdp", input.sdp);
    body.set(
      "session",
      JSON.stringify({
        type: "realtime",
        model: (input.settings ?? DEFAULT_VOICE_SETTINGS).realtime.model,
        output_modalities: ["audio"],
        audio: {
          input: (input.settings ?? DEFAULT_VOICE_SETTINGS).realtime.audio.input,
          output: { voice: "marin" },
        },
        instructions: REALTIME_INSTRUCTIONS,
        tools: REALTIME_TOOLS,
        tool_choice: "auto",
      }),
    );
    const response = await (this.opts.fetch ?? fetch)("https://api.openai.com/v1/realtime/calls", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.apiKey}` },
      body,
    });
    const answerSdp = await response.text();
    const location = response.headers.get("location") ?? "";
    const providerSessionId = location.split("/").pop() ?? "";
    if (!response.ok || !idPattern.test(providerSessionId) || !answerSdp.startsWith("v=0"))
      throw new Error(`call creation HTTP ${response.status}`);
    const active: ActiveCall = {
      voiceSessionId: input.voiceSessionId,
      providerSessionId,
      connected: false,
      closed: false,
      seen: new Set(),
      reconnectAttempt: 0,
    };
    this.calls.set(input.voiceSessionId, active);
    await this.openSocket(active);
    return { answerSdp, providerSessionId };
  }

  private async openSocket(active: ActiveCall): Promise<void> {
    const socket = await (this.opts.socketFactory ?? defaultSocketFactory)(
      sidebandUrl(active.providerSessionId),
      { headers: { Authorization: `Bearer ${this.opts.apiKey}` } },
    );
    active.socket = socket;
    active.connected = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const opened = () => {
        if (active.closed || this.calls.get(active.voiceSessionId) !== active) {
          socket.close();
          return;
        }
        active.connected = true;
        this.sendSettingsUpdate(active, socket);
        if (!settled) {
          settled = true;
          active.reconnectAttempt = 0;
          resolve();
        }
      };
      const failed = (e: unknown) => {
        if (!settled) {
          settled = true;
          reject(e instanceof Error ? e : new Error("sideband unavailable"));
        }
        this.opts.onError?.(e);
      };
      const message = (event: any) =>
        this.handleMessage(
          active,
          typeof event?.data === "string" ? event.data : String(event?.data ?? event),
        );
      const closed = () => {
        active.connected = false;
        active.socket = undefined;
        if (!settled) failed(new Error("sideband unavailable"));
        if (!active.closed) this.scheduleReconnect(active);
      };
      if (socket.on) {
        socket.on("open", opened);
        socket.on("message", message);
        socket.on("error", failed);
        socket.on("close", closed);
      }
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- minimal injected socket contract
      socket.onopen = opened;
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- minimal injected socket contract
      socket.onmessage = message;
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- minimal injected socket contract
      socket.onerror = failed;
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- minimal injected socket contract
      socket.onclose = closed;
    });
  }

  private handleMessage(active: ActiveCall, raw: string): void {
    if (active.closed || this.calls.get(active.voiceSessionId) !== active) return;
    const event = parseRealtimeEvent(raw);
    if (event?.type === "session.updated" && active.settingsUpdate) {
      const pending = active.settingsUpdate;
      if (!this.settingsUpdateMatches(event.session, pending.audio)) {
        clearTimeout(pending.timer);
        active.settingsUpdate = undefined;
        pending.reject(new Error("OpenAI returned mismatched session settings"));
        return;
      }
      clearTimeout(pending.timer);
      active.settingsUpdate = undefined;
      pending.resolve();
      return;
    }
    if (event?.type === "error" && active.settingsUpdate) {
      const providerError = event.error as { event_id?: unknown; message?: unknown } | undefined;
      if (providerError?.event_id === active.settingsUpdate.eventId) {
        const pending = active.settingsUpdate;
        clearTimeout(pending.timer);
        active.settingsUpdate = undefined;
        pending.reject(
          Object.assign(
            new Error(
              typeof providerError.message === "string"
                ? providerError.message
                : "OpenAI rejected session settings",
            ),
            { code: "provider_rejected" },
          ),
        );
        return;
      }
    }
    if (
      !event ||
      event.type !== "response.function_call_arguments.done" ||
      typeof event.call_id !== "string" ||
      typeof event.name !== "string" ||
      !idPattern.test(event.call_id)
    )
      return;
    if (
      event.name !== "delegate_to_operator" &&
      event.name !== "cancel_operator_task" &&
      event.name !== "steer_operator"
    )
      return;
    if (active.seen.has(event.call_id)) return;
    let args: any = {};
    if (typeof event.arguments === "string") {
      try {
        args = JSON.parse(event.arguments);
      } catch {
        return;
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) return;
    if (event.name === "delegate_to_operator" || event.name === "steer_operator") {
      if (typeof args.instruction !== "string") return;
      const instruction = args.instruction.trim();
      if (
        !instruction ||
        (event.name === "steer_operator" && instruction.length > MAX_STEER_INSTRUCTION_CHARS)
      )
        return;
      args.instruction = instruction;
    }
    active.seen.add(event.call_id);
    const call: FunctionCall = {
      voiceSessionId: active.voiceSessionId,
      providerSessionId: active.providerSessionId,
      providerCallId: event.call_id,
      name: event.name as FunctionCall["name"],
      ...(event.name === "delegate_to_operator" || event.name === "steer_operator"
        ? { instruction: args.instruction }
        : {}),
    };
    Promise.resolve(this.opts.onFunctionCall(call)).catch((e) => this.opts.onError?.(e));
  }

  private settingsUpdateMatches(session: unknown, audio: VoiceAudioSettings): boolean {
    const input = (session as any)?.audio?.input;
    if (!input) return false;
    const actualNoise = input.noise_reduction ?? null;
    const expectedNoise = audio.input.noise_reduction;
    if (
      (expectedNoise === null && actualNoise !== null) ||
      (expectedNoise !== null && actualNoise?.type !== expectedNoise.type)
    )
      return false;
    const actualTurn = input.turn_detection;
    const expectedTurn = audio.input.turn_detection;
    if (actualTurn?.type !== expectedTurn.type) return false;
    return expectedTurn.type === "server_vad"
      ? actualTurn.threshold === expectedTurn.threshold
      : actualTurn.eagerness === expectedTurn.eagerness;
  }

  private sendSettingsUpdate(active: ActiveCall, socket: Socket): void {
    const pending = active.settingsUpdate;
    if (!pending || pending.lastSocket === socket || !active.connected) return;
    pending.lastSocket = socket;
    try {
      socket.send(
        JSON.stringify({
          event_id: pending.eventId,
          type: "session.update",
          session: { type: "realtime", audio: pending.audio },
        }),
      );
    } catch {
      pending.lastSocket = undefined;
    }
  }

  async updateSession(input: {
    voiceSessionId: string;
    providerSessionId: string;
    audio: VoiceAudioSettings;
  }): Promise<void> {
    const active = this.calls.get(input.voiceSessionId);
    if (!active || active.closed || active.providerSessionId !== input.providerSessionId)
      throw new Error("voice session fencing failure");
    if (active.settingsUpdate)
      throw Object.assign(new Error("settings update already pending"), {
        code: "apply_pending",
      });
    await this.waitUntilConnected(input);
    await new Promise<void>((resolve, reject) => {
      const eventId = `settings_${crypto.randomUUID()}`;
      const timer = setTimeout(() => {
        if (active.settingsUpdate?.eventId !== eventId) return;
        active.settingsUpdate = undefined;
        reject(
          Object.assign(new Error("OpenAI session settings update timed out"), { code: "timeout" }),
        );
      }, 8_000);
      active.settingsUpdate = { eventId, audio: input.audio, resolve, reject, timer };
      if (active.socket) this.sendSettingsUpdate(active, active.socket);
    });
  }

  private scheduleReconnect(active: ActiveCall): void {
    if (active.reconnectTimer || active.closed || this.calls.get(active.voiceSessionId) !== active)
      return;
    const min = Math.max(0, this.opts.reconnectMinMs ?? 100);
    const max = Math.max(min, this.opts.reconnectMaxMs ?? 2_000);
    const delay = Math.min(max, min * 2 ** active.reconnectAttempt++);
    active.reconnectTimer = setTimeout(() => {
      active.reconnectTimer = undefined;
      this.openSocket(active).catch(() => this.scheduleReconnect(active));
    }, delay);
  }

  async sendFunctionOutput(input: {
    voiceSessionId: string;
    providerSessionId: string;
    providerCallId: string;
    output: unknown;
    createResponse?: boolean;
  }): Promise<void> {
    const active = this.calls.get(input.voiceSessionId);
    if (!active || active.closed || active.providerSessionId !== input.providerSessionId)
      throw new Error("voice session fencing failure");
    if (!active.connected || !active.socket)
      throw Object.assign(new Error("sideband unavailable before send"), {
        code: "unavailable-before-send",
      });
    const frame = JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: input.providerCallId,
        output: typeof input.output === "string" ? input.output : JSON.stringify(input.output),
      },
    });
    try {
      active.socket.send(frame);
      if (input.createResponse !== false)
        active.socket.send(JSON.stringify({ type: "response.create" }));
    } catch (error) {
      throw Object.assign(new Error("function output send ambiguous"), {
        code: "ambiguous-send",
        cause: error,
      });
    }
  }

  forceTransportDropForTest(voiceSessionId: string): boolean {
    const active = this.calls.get(voiceSessionId);
    if (!active?.connected || !active.socket) return false;
    active.socket.close();
    return true;
  }
  async waitUntilConnected(
    input: { voiceSessionId: string; providerSessionId: string },
    timeoutMs = 5_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = this.calls.get(input.voiceSessionId);
      if (
        active?.providerSessionId === input.providerSessionId &&
        active.connected &&
        active.socket
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw Object.assign(new Error("sideband unavailable"), { code: "unavailable-before-send" });
  }
  closeCall(voiceSessionId: string): void {
    const active = this.calls.get(voiceSessionId);
    if (!active) return;
    active.closed = true;
    if (active.settingsUpdate) {
      clearTimeout(active.settingsUpdate.timer);
      active.settingsUpdate.reject(new Error("Realtime call closed during settings update"));
      active.settingsUpdate = undefined;
    }
    if (active.reconnectTimer) clearTimeout(active.reconnectTimer);
    active.socket?.close();
    this.calls.delete(voiceSessionId);
  }
  closeAll(): void {
    for (const id of this.calls.keys()) this.closeCall(id);
  }
}
