import {
  PHONE_LINE_DEFAULT_DTMF_PAUSE_MS,
  PHONE_LINE_DTMF_PATTERN,
  phoneLineCallCommandAckSchema,
  phoneLineCallCommandRequestSchema,
  phoneLineCallCommandSchema,
  phoneLineCallStateEventSchema,
  phoneLineControlSnapshotSchema,
  type PhoneLineCallCommand,
  type PhoneLineCallCommandAck,
  type PhoneLineCallCommandRequest,
  type PhoneLineCallStateEvent,
  type PhoneLineControlSnapshot,
  type PhoneLineTargetAudioRoute,
} from "@overseer/protocol";
import type { PhoneCallControlAdapter } from "./phone-call-tools.ts";

const MAX_PHONE_LINE_BODY_BYTES = 16_384;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 20_000;
const DTMF_TONE_BUDGET_PER_CHAR_MS = 1_100;

export type PhoneLinePrincipal =
  | { kind: "admin"; ownedDesktop?: true }
  | { kind: "device"; deviceId: string };

export type PhoneLineCallStateListener = (
  event: PhoneLineCallStateEvent,
  previous: PhoneLineCallStateEvent | null,
) => void;

export type PhoneLineLiveSettingsPayload = {
  revision: number;
  answerRingDelay: number;
  audioBackend: "auto" | "native" | "vocalis";
};

export type PhoneLineControlBridgeOptions = {
  commandTimeoutMs?: number;
  keepaliveIntervalMs?: number;
  /**
   * Explicitly pinned Android device ID authorized to operate the Redmi phone-line endpoints
   * (`OVERSEER_PHONE_LINE_DEVICE_ID`).
   *
   * Strict fail-closed pinning invariant:
   * - Device principals (`principal.kind === "device"`) are rejected with HTTP 403 unless
   *   `authorizedDeviceId` is explicitly configured AND matches `principal.deviceId`.
   * - Client-supplied `hasDialerRole: true` is never trusted from an unpinned or non-matching
   *   device.
   * - Remote commands are only routed to the explicitly pinned `authorizedDeviceId` (or `admin`).
   */
  authorizedDeviceId?: string;
  getLiveSettings?: () => PhoneLineLiveSettingsPayload | null;
  now?: () => Date;
  createCommandId?: () => string;
  onError?: (error: unknown) => void;
};

type Subscriber = {
  id: string;
  deviceId: string;
  connectedAtMs: number;
  send(chunk: string): boolean;
  close(): void;
};

type PendingCommand = {
  commandId: string;
  targetDeviceId: string;
  resolve(ack: PhoneLineCallCommandAck): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export class PhoneLineControlError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "PhoneLineControlError";
    this.code = code;
    this.status = status;
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

function formatSseEvent(event: string, data: unknown, id?: string): string {
  const lines: string[] = [];
  if (id) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

function isStaleEvent(
  incoming: PhoneLineCallStateEvent,
  existing: PhoneLineCallStateEvent | undefined,
): boolean {
  if (!existing) return false;
  if (incoming.sequence !== undefined && existing.sequence !== undefined) {
    return incoming.sequence < existing.sequence;
  }
  const incomingMs = Date.parse(incoming.timestamp);
  const existingMs = Date.parse(existing.timestamp);
  if (Number.isFinite(incomingMs) && Number.isFinite(existingMs) && incomingMs < existingMs) {
    return true;
  }
  return false;
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLength = Number(declared);
    if (!Number.isFinite(parsedLength) || parsedLength < 0) {
      await request.body?.cancel().catch(() => undefined);
      throw new PhoneLineControlError("invalid_request", "Invalid Content-Length header.", 400);
    }
    if (parsedLength > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new PhoneLineControlError("payload_too_large", "Request body is too large.", 413);
    }
  }
  const reader = request.body?.getReader();
  if (!reader) {
    throw new PhoneLineControlError("invalid_request", "Request body is required.", 400);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Request body is too large").catch(() => undefined);
        throw new PhoneLineControlError("payload_too_large", "Request body is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
    return JSON.parse(text);
  } catch {
    throw new PhoneLineControlError("invalid_request", "Invalid UTF-8 or JSON payload.", 400);
  }
}

/**
 * Self-contained daemon bridge for Redmi phone-line call state streaming and remote call control.
 */
export class PhoneLineControlBridge {
  readonly #commandTimeoutMs: number;
  readonly #keepaliveIntervalMs: number;
  readonly #now: () => Date;
  readonly #createCommandId: () => string;
  readonly #onError?: (error: unknown) => void;

  readonly #subscribers = new Map<string, Subscriber>();
  readonly #deviceStates = new Map<string, { event: PhoneLineCallStateEvent; updatedAt: string }>();
  readonly #pendingCommands = new Map<string, PendingCommand>();
  readonly #listeners = new Set<PhoneLineCallStateListener>();

  #authorizedDeviceId: string | null;
  #liveSettingsProvider: (() => PhoneLineLiveSettingsPayload | null) | null;
  #activeDeviceId: string | null = null;
  #closed = false;

  constructor(options: PhoneLineControlBridgeOptions = {}) {
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.#authorizedDeviceId = options.authorizedDeviceId?.trim() || null;
    this.#liveSettingsProvider = options.getLiveSettings ?? null;
    this.#now = options.now ?? (() => new Date());
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#onError = options.onError;
  }

  /** Registers a provider for live phone-line settings pushed on SSE connect. */
  setLiveSettingsProvider(provider: (() => PhoneLineLiveSettingsPayload | null) | null): void {
    this.#liveSettingsProvider = provider;
  }

  /** Broadcasts updated phone-line settings to all connected command-stream subscribers. */
  notifySettingsUpdated(settings: PhoneLineLiveSettingsPayload): void {
    if (this.#closed) return;
    const chunk = formatSseEvent("settings_updated", {
      revision: settings.revision,
      answerRingDelay: settings.answerRingDelay,
      audioBackend: settings.audioBackend,
      timestamp: this.#now().toISOString(),
    });
    for (const subscriber of Array.from(this.#subscribers.values())) {
      subscriber.send(chunk);
    }
  }

  /** Restricts device-scoped phone-line control routes to a single designated Android device ID. */
  setAuthorizedDeviceId(deviceId: string | null): void {
    this.#authorizedDeviceId = deviceId?.trim() || null;
    if (this.#authorizedDeviceId && this.#activeDeviceId !== this.#authorizedDeviceId) {
      this.#activeDeviceId = null;
    }
  }

  authorizedDeviceId(): string | null {
    return this.#authorizedDeviceId;
  }

  /** Explicitly releases the bound first-claim phone-line device slot. */
  clearActiveDevice(): void {
    this.#activeDeviceId = null;
  }

  /**
   * Strictly fail-closed device authorization check:
   * Rejects every `device` principal with HTTP 403 unless `authorizedDeviceId` is explicitly
   * configured (`OVERSEER_PHONE_LINE_DEVICE_ID` or constructor/`setAuthorizedDeviceId`) AND
   * matches `principal.deviceId`. Never trusts client-supplied `hasDialerRole: true` when unpinned.
   */
  assertDeviceAuthorized(principal: PhoneLinePrincipal): void {
    if (principal.kind === "admin") return;
    if (!this.#authorizedDeviceId) {
      throw new PhoneLineControlError(
        "forbidden",
        "Phone-line control requires an explicitly pinned authorizedDeviceId (OVERSEER_PHONE_LINE_DEVICE_ID).",
        403,
      );
    }
    if (principal.deviceId !== this.#authorizedDeviceId) {
      throw new PhoneLineControlError(
        "forbidden",
        "This Android device is not authorized for phone-line control.",
        403,
      );
    }
  }

  /** Returns the most recently reported authoritative cellular call state for the active line device. */
  currentCallState(): PhoneLineCallStateEvent | null {
    const deviceId = this.#resolvedLineDeviceId();
    if (!deviceId) return null;
    return this.#deviceStates.get(deviceId)?.event ?? null;
  }

  /** True when cellular call state is `"dialing"` or `"active"`. */
  isCellularCallActive(): boolean {
    const state = this.currentCallState()?.state;
    return state === "active" || state === "dialing";
  }

  /** True when cellular call state is `"ringing"`, `"dialing"`, or `"active"`. */
  isCellularCallInProgress(): boolean {
    const state = this.currentCallState()?.state;
    return state === "ringing" || state === "dialing" || state === "active";
  }

  /** Snapshot returned by `GET /v1/phone-line/call-state`. */
  snapshot(forPrincipal?: PhoneLinePrincipal): PhoneLineControlSnapshot {
    if (forPrincipal?.kind === "device") {
      this.assertDeviceAuthorized(forPrincipal);
      const deviceId = forPrincipal.deviceId;
      const connected = this.#subscribers.has(deviceId);
      const entry = this.#deviceStates.get(deviceId);
      return phoneLineControlSnapshotSchema.parse({
        connected,
        deviceId: connected || entry ? deviceId : null,
        callState: entry?.event ?? null,
        updatedAt: entry?.updatedAt ?? null,
      });
    }
    const subscriber = this.#selectSubscriber();
    const deviceId = subscriber?.deviceId ?? this.#resolvedLineDeviceId();
    const entry = deviceId ? this.#deviceStates.get(deviceId) : undefined;
    return phoneLineControlSnapshotSchema.parse({
      connected: subscriber !== undefined,
      deviceId,
      callState: entry?.event ?? null,
      updatedAt: entry?.updatedAt ?? null,
    });
  }

  /** Subscribe to authoritative cellular call state updates (used by Wave 3C audio gating). */
  onCallStateChange(listener: PhoneLineCallStateListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Records an authoritative cellular call state event reported by the authorized Redmi client.
   * Discards stale out-of-order snapshots (by monotonic `sequence` when present, else `timestamp`).
   */
  recordCallState(
    rawEvent: unknown,
    deviceId: string,
    principal?: PhoneLinePrincipal,
  ): PhoneLineCallStateEvent {
    if (principal) this.assertDeviceAuthorized(principal);
    const parsed = phoneLineCallStateEventSchema.safeParse(rawEvent);
    if (!parsed.success) {
      throw new PhoneLineControlError(
        "invalid_request",
        parsed.error.issues.map((issue) => issue.message).join("; ") ||
          "Invalid phone-line call state event.",
        400,
      );
    }
    const event = parsed.data;
    const existingForDevice = this.#deviceStates.get(deviceId)?.event;
    if (isStaleEvent(event, existingForDevice)) {
      return existingForDevice!;
    }

    const updatedAt = this.#now().toISOString();
    const previousActive = this.currentCallState();
    this.#deviceStates.set(deviceId, { event, updatedAt });

    const isPinnedDevice =
      this.#authorizedDeviceId !== null && this.#authorizedDeviceId === deviceId;
    const isAdmin = deviceId === "admin";
    const canOccupySlot = isPinnedDevice || isAdmin;

    if (canOccupySlot) {
      this.#activeDeviceId = deviceId;
      for (const listener of Array.from(this.#listeners)) {
        try {
          listener(event, previousActive);
        } catch (error) {
          this.#onError?.(error);
        }
      }
    }
    return event;
  }

  /** Opens an authenticated SSE command stream for the given device ID. */
  openCommandStream(
    deviceId: string,
    signal?: AbortSignal,
    principal?: PhoneLinePrincipal,
  ): Response {
    if (principal) this.assertDeviceAuthorized(principal);
    if (this.#closed) {
      throw new PhoneLineControlError("unavailable", "Phone-line control bridge is closed.", 503);
    }
    const encoder = new TextEncoder();
    const subscriberId = crypto.randomUUID();
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let streamClosed = false;
    let onAbort: (() => void) | undefined;

    const cleanup = () => {
      if (streamClosed) return;
      streamClosed = true;
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = undefined;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
      const current = this.#subscribers.get(deviceId);
      if (current?.id === subscriberId) {
        this.#subscribers.delete(deviceId);
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const subscriber: Subscriber = {
          id: subscriberId,
          deviceId,
          connectedAtMs: this.#now().getTime(),
          send: (chunk: string) => {
            if (streamClosed) return false;
            try {
              controller.enqueue(encoder.encode(chunk));
              return true;
            } catch {
              cleanup();
              return false;
            }
          },
          close: () => {
            if (streamClosed) return;
            cleanup();
            try {
              controller.close();
            } catch {
              // Already closed.
            }
          },
        };

        const existing = this.#subscribers.get(deviceId);
        if (existing) existing.close();
        this.#subscribers.set(deviceId, subscriber);
        if (
          this.#activeDeviceId === null &&
          (this.#authorizedDeviceId === deviceId ||
            deviceId === "admin" ||
            this.#deviceStates.get(deviceId)?.event.hasDialerRole === true)
        ) {
          this.#activeDeviceId = deviceId;
        }

        subscriber.send(
          formatSseEvent("connected", {
            deviceId,
            timestamp: this.#now().toISOString(),
          }),
        );
        if (this.#liveSettingsProvider) {
          try {
            const liveSettings = this.#liveSettingsProvider();
            if (liveSettings) {
              subscriber.send(
                formatSseEvent("settings_updated", {
                  revision: liveSettings.revision,
                  answerRingDelay: liveSettings.answerRingDelay,
                  audioBackend: liveSettings.audioBackend,
                  timestamp: this.#now().toISOString(),
                }),
              );
            }
          } catch (error) {
            this.#onError?.(error);
          }
        }

        if (this.#keepaliveIntervalMs > 0) {
          keepalive = setInterval(() => {
            if (!subscriber.send(": keepalive\n\n")) {
              cleanup();
            }
          }, this.#keepaliveIntervalMs);
          unrefTimer(keepalive);
        }

        if (signal) {
          onAbort = () => subscriber.close();
          if (signal.aborted) {
            subscriber.close();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  /**
   * Immediately disconnects a revoked or removed Android device: closes its SSE stream, clears
   * its cached call state and active slot, and fails any pending commands waiting on it.
   */
  disconnectDevice(deviceId: string): void {
    const subscriber = this.#subscribers.get(deviceId);
    if (subscriber) {
      subscriber.close();
      this.#subscribers.delete(deviceId);
    }
    this.#deviceStates.delete(deviceId);
    if (this.#activeDeviceId === deviceId) {
      this.#activeDeviceId = null;
    }
    for (const [commandId, pending] of Array.from(this.#pendingCommands.entries())) {
      if (pending.targetDeviceId !== deviceId) continue;
      clearTimeout(pending.timer);
      this.#pendingCommands.delete(commandId);
      pending.reject(
        new PhoneLineControlError(
          "device_offline",
          "Phone-line Android device was disconnected or revoked.",
          503,
        ),
      );
    }
  }

  /** Accepts an explicit command acknowledgement from the Redmi client. */
  recordCommandAck(rawAck: unknown, principal: PhoneLinePrincipal): PhoneLineCallCommandAck {
    this.assertDeviceAuthorized(principal);
    const parsed = phoneLineCallCommandAckSchema.safeParse(rawAck);
    if (!parsed.success) {
      throw new PhoneLineControlError(
        "invalid_request",
        parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid command ack.",
        400,
      );
    }
    const ack = parsed.data;
    const pending = this.#pendingCommands.get(ack.commandId);
    if (!pending) {
      return ack;
    }
    if (principal.kind === "device" && principal.deviceId !== pending.targetDeviceId) {
      throw new PhoneLineControlError(
        "forbidden",
        "Command acknowledgement does not match the target phone-line device.",
        403,
      );
    }
    clearTimeout(pending.timer);
    this.#pendingCommands.delete(ack.commandId);
    pending.resolve(ack);
    return ack;
  }

  /** Dispatches a validated command to the connected Redmi client and awaits its ack. */
  async dispatchCommand(
    request: PhoneLineCallCommandRequest,
    options: { timeoutMs?: number } = {},
  ): Promise<PhoneLineCallCommandAck> {
    if (this.#closed) {
      throw new PhoneLineControlError("unavailable", "Phone-line control bridge is closed.", 503);
    }
    const parsedReq = phoneLineCallCommandRequestSchema.safeParse(request);
    if (!parsedReq.success) {
      throw new PhoneLineControlError(
        "invalid_request",
        parsedReq.error.issues.map((issue) => issue.message).join("; ") ||
          "Invalid phone-line command.",
        400,
      );
    }
    const subscriber = this.#selectSubscriber();
    if (!subscriber) {
      throw new PhoneLineControlError(
        "device_offline",
        "No authorized phone-line Android device is connected to the command stream.",
        503,
      );
    }
    const commandId = this.#createCommandId();
    const command: PhoneLineCallCommand = phoneLineCallCommandSchema.parse({
      ...parsedReq.data,
      commandId,
      issuedAt: this.#now().toISOString(),
    });
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutFor(command);

    return await new Promise<PhoneLineCallCommandAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingCommands.delete(commandId);
        reject(
          new PhoneLineControlError(
            "command_timeout",
            `Timed out waiting for phone-line ack for ${command.type} (${commandId}).`,
            504,
          ),
        );
      }, timeoutMs);
      unrefTimer(timer);

      this.#pendingCommands.set(commandId, {
        commandId,
        targetDeviceId: subscriber.deviceId,
        resolve,
        reject,
        timer,
      });

      const sent = subscriber.send(formatSseEvent("command", command, commandId));
      if (!sent) {
        clearTimeout(timer);
        this.#pendingCommands.delete(commandId);
        reject(
          new PhoneLineControlError(
            "device_offline",
            "Phone-line Android command stream disconnected while sending command.",
            503,
          ),
        );
      }
    });
  }

  answerCall(options: { callId?: string; timeoutMs?: number } = {}) {
    return this.dispatchCommand(
      {
        type: "answer",
        ...(options.callId ? { callId: options.callId } : {}),
      },
      { timeoutMs: options.timeoutMs },
    );
  }

  endCallCommand(options: { callId?: string; reason?: string; timeoutMs?: number } = {}) {
    return this.dispatchCommand(
      {
        type: "end_call",
        ...(options.callId ? { callId: options.callId } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
      },
      { timeoutMs: options.timeoutMs },
    );
  }

  placeCall(phoneNumber: string, options: { timeoutMs?: number } = {}) {
    return this.dispatchCommand(
      {
        type: "place_call",
        phoneNumber,
      },
      { timeoutMs: options.timeoutMs },
    );
  }

  sendDtmfCommand(
    digits: string,
    options: { callId?: string; pauseMs?: number; timeoutMs?: number } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "send_dtmf",
        digits,
        ...(options.callId ? { callId: options.callId } : {}),
        ...(options.pauseMs !== undefined ? { pauseMs: options.pauseMs } : {}),
      },
      { timeoutMs: options.timeoutMs },
    );
  }

  routeAudio(
    route: PhoneLineTargetAudioRoute = "usb_headset",
    options: { timeoutMs?: number } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "route_audio",
        route,
      },
      { timeoutMs: options.timeoutMs },
    );
  }

  /**
   * Adapts this bridge to `PhoneCallControlAdapter` (from `phone-call-tools.ts`) so
   * `end_phone_call` and `send_dtmf` forward directly to the Redmi `InCallService` and await acks.
   */
  asPhoneCallControlAdapter(): PhoneCallControlAdapter {
    return {
      endCall: async ({ reason }) => {
        const subscriber = this.#selectSubscriber();
        const targetDeviceId = subscriber?.deviceId ?? this.#resolvedLineDeviceId();
        const current = targetDeviceId
          ? (this.#deviceStates.get(targetDeviceId)?.event ?? null)
          : null;
        if (current && (current.state === "idle" || current.state === "ended")) {
          return;
        }
        const ack = await this.endCallCommand({
          callId: current?.callId ?? undefined,
          reason,
        });
        if (!ack.ok) {
          throw new Error(ack.error ?? "Phone-line end_call command was rejected.");
        }
      },
      sendDtmf: async ({ digits, pauseMs }) => {
        if (!PHONE_LINE_DTMF_PATTERN.test(digits)) {
          throw new Error("Invalid DTMF digit sequence.");
        }
        const subscriber = this.#selectSubscriber();
        const targetDeviceId = subscriber?.deviceId ?? this.#resolvedLineDeviceId();
        const current = targetDeviceId
          ? (this.#deviceStates.get(targetDeviceId)?.event ?? null)
          : null;
        if (current && current.state !== "active" && current.state !== "dialing") {
          throw new Error(`Cannot send DTMF while cellular call state is ${current.state}.`);
        }
        const ack = await this.sendDtmfCommand(digits, {
          callId: current?.callId ?? undefined,
          pauseMs,
        });
        if (!ack.ok) {
          throw new Error(ack.error ?? "Phone-line send_dtmf command was rejected.");
        }
      },
    };
  }

  /** Closes all active SSE subscribers and rejects any pending command waits. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const subscriber of Array.from(this.#subscribers.values())) {
      subscriber.close();
    }
    this.#subscribers.clear();
    for (const [commandId, pending] of this.#pendingCommands) {
      clearTimeout(pending.timer);
      this.#pendingCommands.delete(commandId);
      pending.reject(
        new PhoneLineControlError("unavailable", "Phone-line control bridge closed.", 503),
      );
    }
    this.#listeners.clear();
  }

  #resolvedLineDeviceId(): string | null {
    if (this.#authorizedDeviceId) return this.#authorizedDeviceId;
    if (this.#activeDeviceId) return this.#activeDeviceId;
    return null;
  }

  /**
   * Strict fail-closed command target selection:
   * - If `authorizedDeviceId` is pinned, ONLY that device (or `admin`) may receive commands.
   * - When unpinned, only `admin` is eligible — never any unpinned Android device.
   */
  #selectSubscriber(): Subscriber | undefined {
    if (this.#authorizedDeviceId) {
      return this.#subscribers.get(this.#authorizedDeviceId) ?? this.#subscribers.get("admin");
    }
    return this.#subscribers.get("admin");
  }

  #defaultTimeoutFor(command: PhoneLineCallCommand): number {
    if (command.type === "send_dtmf") {
      const pauseMs = command.pauseMs ?? PHONE_LINE_DEFAULT_DTMF_PAUSE_MS;
      const estimatedMs = command.digits.length * (DTMF_TONE_BUDGET_PER_CHAR_MS + pauseMs) + 5_000;
      return Math.max(this.#commandTimeoutMs, estimatedMs);
    }
    return this.#commandTimeoutMs;
  }
}

export type PhoneLineControlRouteOptions = {
  principal: PhoneLinePrincipal;
  disableRequestTimeout?: () => void;
};

const jsonResponse = (value: unknown, status = 200) => Response.json(value, { status });
const errorResponse = (code: string, message: string, status = 400) =>
  jsonResponse({ error: { code, message } }, status);

function principalDeviceId(principal: PhoneLinePrincipal): string {
  return principal.kind === "device" ? principal.deviceId : "admin";
}

/**
 * Self-contained HTTP+SSE route handler mounted in `apps/control/src/service.ts` under
 * `/v1/phone-line/*`.
 */
export async function handlePhoneLineControlRoute(
  request: Request,
  url: URL,
  bridge: PhoneLineControlBridge | undefined,
  options: PhoneLineControlRouteOptions,
): Promise<Response | undefined> {
  const path = url.pathname;
  if (
    path !== "/v1/phone-line/call-state" &&
    path !== "/v1/phone-line/commands/stream" &&
    path !== "/v1/phone-line/commands/ack" &&
    path !== "/v1/phone-line/commands"
  ) {
    return undefined;
  }

  if (!bridge) {
    return errorResponse("unavailable", "Phone-line call control is unavailable.", 503);
  }

  try {
    if (path === "/v1/phone-line/call-state") {
      if (request.method === "GET") {
        return jsonResponse(bridge.snapshot(options.principal));
      }
      if (request.method === "POST") {
        const body = await readBoundedJson(request, MAX_PHONE_LINE_BODY_BYTES);
        const recorded = bridge.recordCallState(
          body,
          principalDeviceId(options.principal),
          options.principal,
        );
        return jsonResponse({
          ok: true,
          callState: recorded,
          snapshot: bridge.snapshot(options.principal),
        });
      }
      return errorResponse("method_not_allowed", "Unsupported phone-line call-state request.", 405);
    }

    if (path === "/v1/phone-line/commands/stream") {
      if (request.method !== "GET") {
        return errorResponse("method_not_allowed", "Unsupported phone-line stream request.", 405);
      }
      options.disableRequestTimeout?.();
      return bridge.openCommandStream(
        principalDeviceId(options.principal),
        request.signal,
        options.principal,
      );
    }

    if (path === "/v1/phone-line/commands/ack") {
      if (request.method !== "POST") {
        return errorResponse("method_not_allowed", "Unsupported phone-line ack request.", 405);
      }
      const body = await readBoundedJson(request, MAX_PHONE_LINE_BODY_BYTES);
      const ack = bridge.recordCommandAck(body, options.principal);
      return jsonResponse({ ok: true, ack });
    }

    if (path === "/v1/phone-line/commands") {
      if (request.method !== "POST") {
        return errorResponse("method_not_allowed", "Unsupported phone-line command request.", 405);
      }
      if (options.principal.kind !== "admin") {
        return errorResponse(
          "forbidden",
          "Dispatching phone-line call commands requires admin authorization.",
          403,
        );
      }
      options.disableRequestTimeout?.();
      const body = await readBoundedJson(request, MAX_PHONE_LINE_BODY_BYTES);
      const parsed = phoneLineCallCommandRequestSchema.safeParse(body);
      if (!parsed.success) {
        return errorResponse(
          "invalid_request",
          parsed.error.issues.map((issue) => issue.message).join("; ") ||
            "Invalid phone-line command request.",
          400,
        );
      }
      const ack = await bridge.dispatchCommand(parsed.data);
      return jsonResponse(ack, ack.ok ? 200 : 409);
    }

    return undefined;
  } catch (error) {
    if (error instanceof PhoneLineControlError) {
      return errorResponse(error.code, error.message, error.status);
    }
    return errorResponse("unavailable", "Phone-line control operation failed.", 500);
  }
}
