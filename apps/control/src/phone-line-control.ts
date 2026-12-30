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
  type PhoneLineDeviceRole,
  type PhoneLineOutboundDeviceRole,
  type PhoneLineTargetAudioRoute,
  type VocalisHealthSummary,
} from "@overseer/protocol";
import type { PhoneCallControlAdapter } from "./phone-call-tools.ts";

const MAX_PHONE_LINE_BODY_BYTES = 16_384;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 20_000;
/** Every second keepalive in a row that a phone lets pass asks it for an answer. */
const PING_EVERY = 2;
/**
 * A phone counts as gone 100 to 120 seconds after its last word. By then it has had at least 40
 * seconds for each of two pings. It gives up on an answer that does not get through after 25.
 */
const GONE_AFTER = 6;
/** Longer than the longest pause of a phone that reconnects by itself, which is 15 seconds. */
const DEFAULT_WAKE_WAIT_MS = 20_000;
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
  allowBluetoothListenIn?: boolean;
  vocalisGatewayHealthy?: boolean;
  fullLineDeviceId?: string | null;
  outboundCompanionDeviceId?: string | null;
  defaultOutboundDeviceRole?: PhoneLineOutboundDeviceRole;
};

export type PhoneLineDeviceRoutingConfig = {
  fullLineDeviceId?: string | null;
  outboundCompanionDeviceId?: string | null;
  defaultOutboundDeviceRole?: PhoneLineOutboundDeviceRole;
};

export type PhoneLineWakeDeviceFn = (deviceId: string) => Promise<boolean | void> | boolean | void;

export type PhoneLineControlBridgeOptions = {
  commandTimeoutMs?: number;
  keepaliveIntervalMs?: number;
  /** How long a call waits for a phone that is not connected, after the wake push if there is one. */
  wakeWaitMs?: number;
  /**
   * Explicitly pinned Android device ID authorized to operate the full-line phone endpoints
   * (`OVERSEER_PHONE_LINE_DEVICE_ID` env fallback when DB `fullLineDeviceId` is null).
   *
   * Strict fail-closed pinning invariant:
   * - Device principals (`principal.kind === "device"`) are rejected with HTTP 403 unless
   *   at least one authorized device (`fullLineDeviceId` or `outboundCompanionDeviceId`) is
   *   explicitly configured AND matches `principal.deviceId`.
   * - Client-supplied `hasDialerRole: true` is never trusted from an unpinned or non-matching
   *   device.
   * - Remote commands are only routed to explicitly authorized devices (or `admin`).
   */
  authorizedDeviceId?: string;
  fullLineDeviceId?: string | null;
  outboundCompanionDeviceId?: string | null;
  defaultOutboundDeviceRole?: PhoneLineOutboundDeviceRole;
  wakeDevice?: PhoneLineWakeDeviceFn;
  getLiveSettings?: () => PhoneLineLiveSettingsPayload | null;
  getVocalisHealth?: () => VocalisHealthSummary | null;
  now?: () => Date;
  createCommandId?: () => string;
  onError?: (error: unknown) => void;
};

type Subscriber = {
  id: string;
  deviceId: string;
  connectedAtMs: number;
  /** Keepalives since the phone was last heard of. */
  unanswered: number;
  send(chunk: string): boolean;
  close(): void;
};

type PendingCommand = {
  commandId: string;
  targetDeviceId: string;
  resolve(ack: PhoneLineCallCommandAck): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  /** The phone opened another stream, so it may never read the one this was sent into. */
  move?(next: Subscriber): void;
};

type WakeWaiter = {
  /** Asked again on every change, because the roles can move to other phones during the wait. */
  find(): Subscriber | undefined;
  woken: readonly string[];
  resolve(subscriber: Subscriber | undefined): void;
  timer: ReturnType<typeof setTimeout>;
};

export class PhoneLineControlError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(
    code: string,
    message: string,
    status = 400,
    readonly sent = false,
  ) {
    super(message);
    this.name = "PhoneLineControlError";
    this.code = code;
    this.status = status;
  }
}

const phoneOffline = () =>
  new PhoneLineControlError(
    "device_offline",
    "The phone that carries the calls cannot be reached.",
    503,
  );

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

/**
 * Asks a phone whether it is still there. Apps that do not know this command refuse it like any
 * other they do not know, and that is an answer too.
 */
function formatPing(now: Date): string {
  const commandId = crypto.randomUUID();
  const ping = { type: "ping", commandId, issuedAt: now.toISOString() };
  return formatSseEvent("command", ping, commandId);
}

/** The ring delay with which the phone leaves a call to its owner. */
const NEVER_PICKS_UP = 0;

function callStatePriority(state: string | undefined): number {
  if (state === "active") return 3;
  if (state === "dialing") return 2;
  if (state === "ringing") return 1;
  return 0;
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
  readonly #wakeWaitMs: number;
  readonly #now: () => Date;
  readonly #createCommandId: () => string;
  readonly #onError?: (error: unknown) => void;

  readonly #subscribers = new Map<string, Subscriber>();
  readonly #deviceStates = new Map<string, { event: PhoneLineCallStateEvent; updatedAt: string }>();
  readonly #sessionDevices = new Map<string, string>();
  /** The role that a phone keeps for its running call, although the owner has chosen anew since. */
  readonly #rolesOnCall = new Map<string, PhoneLineDeviceRole>();
  readonly #pendingCommands = new Map<string, PendingCommand>();
  readonly #listeners = new Set<PhoneLineCallStateListener>();
  readonly #reachListeners = new Set<() => void>();
  readonly #wakeWaiters = new Set<WakeWaiter>();
  /** When each phone's last stream ended. */
  readonly #leftAt = new Map<string, string>();
  readonly #startedAt: string;

  #envFullLineDeviceId: string | null;
  #dbFullLineDeviceId: string | null;
  #outboundCompanionDeviceId: string | null;
  #defaultOutboundDeviceRole: PhoneLineOutboundDeviceRole;
  #wakeDevice: PhoneLineWakeDeviceFn | null;
  #liveSettingsProvider: (() => PhoneLineLiveSettingsPayload | null) | null;
  #picksUp = true;
  #vocalisHealthProvider: (() => VocalisHealthSummary | null) | null;
  #vocalisHealth: VocalisHealthSummary | null = null;
  #vocalisGatewayHealthy = false;
  #activeDeviceId: string | null = null;
  #closed = false;

  constructor(options: PhoneLineControlBridgeOptions = {}) {
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.#wakeWaitMs = options.wakeWaitMs ?? DEFAULT_WAKE_WAIT_MS;
    this.#envFullLineDeviceId = options.authorizedDeviceId?.trim() || null;
    this.#dbFullLineDeviceId = options.fullLineDeviceId?.trim() || null;
    this.#outboundCompanionDeviceId = options.outboundCompanionDeviceId?.trim() || null;
    this.#defaultOutboundDeviceRole = options.defaultOutboundDeviceRole ?? "auto";
    this.#wakeDevice = options.wakeDevice ?? null;
    this.#liveSettingsProvider = options.getLiveSettings ?? null;
    this.#vocalisHealthProvider = options.getVocalisHealth ?? null;
    this.#now = options.now ?? (() => new Date());
    this.#startedAt = this.#now().toISOString();
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#onError = options.onError;
  }

  /** Registers a provider for live phone-line settings pushed on SSE connect. */
  setLiveSettingsProvider(provider: (() => PhoneLineLiveSettingsPayload | null) | null): void {
    this.#liveSettingsProvider = provider;
  }

  /** Registers an optional Vocalis bridge health provider queried for initial SSE snapshots. */
  setVocalisHealthProvider(provider: (() => VocalisHealthSummary | null) | null): void {
    this.#vocalisHealthProvider = provider;
  }

  /** Returns whether the Vocalis audio bridge gateway is currently reported connected/healthy. */
  isVocalisGatewayHealthy(): boolean {
    const provided = this.#vocalisHealthProvider?.();
    if (provided) return provided.status === "connected";
    return this.#vocalisGatewayHealthy;
  }

  /**
   * Updates cached Vocalis bridge health and emits a `vocalis_health` SSE event to connected
   * Android phone-line subscribers whenever healthy/unhealthy status transitions.
   */
  updateVocalisHealth(health: VocalisHealthSummary): void {
    if (this.#closed) return;
    const prevHealthy = this.#vocalisGatewayHealthy;
    const hadPrior = this.#vocalisHealth !== null;
    const nextHealthy = health.status === "connected";
    this.#vocalisHealth = { ...health };
    this.#vocalisGatewayHealthy = nextHealthy;

    if (!hadPrior || prevHealthy !== nextHealthy) {
      const timestamp = this.#now().toISOString();
      for (const subscriber of Array.from(this.#subscribers.values())) {
        subscriber.send(
          formatSseEvent("vocalis_health", {
            status: health.status,
            healthy: nextHealthy,
            timestamp,
          }),
        );
      }
    }
  }

  /** Registers the FCM Doze wake helper used before timing out offline `place_call` commands. */
  setWakeDevice(wakeDevice: PhoneLineWakeDeviceFn | null): void {
    this.#wakeDevice = wakeDevice;
  }

  /** Updates DB-configured multi-device routing (`full_line`, `outbound_companion`, default outbound role). */
  configureDevices(config: PhoneLineDeviceRoutingConfig): void {
    const onCall = this.#authorizedDeviceIds()
      .filter((id) => this.#isOnCall(id))
      .map((id) => [id, this.roleOnCall(id)] as const);
    if (config.fullLineDeviceId !== undefined) {
      this.#dbFullLineDeviceId = config.fullLineDeviceId?.trim() || null;
    }
    if (config.outboundCompanionDeviceId !== undefined) {
      this.#outboundCompanionDeviceId = config.outboundCompanionDeviceId?.trim() || null;
    }
    if (config.defaultOutboundDeviceRole !== undefined) {
      this.#defaultOutboundDeviceRole = config.defaultOutboundDeviceRole;
    }
    for (const [id, role] of onCall)
      if (this.deviceRole(id) === role) this.#rolesOnCall.delete(id);
      else this.#rolesOnCall.set(id, role);
    if (
      this.#activeDeviceId &&
      this.#activeDeviceId !== "admin" &&
      this.roleOnCall(this.#activeDeviceId) === "disabled"
    ) {
      this.#activeDeviceId = null;
    }
    this.#notifyWakeWaiters();
    this.#reachChanged();
  }

  /**
   * Without a voice nobody would speak on the line, so it lets calls ring. The owner's own setting
   * stays as it is. Each call tells the phones again.
   */
  setPicksUp(picksUp: boolean): void {
    this.#picksUp = picksUp;
    const settings = this.#liveSettingsProvider?.();
    if (settings) this.notifySettingsUpdated(settings);
  }

  /** Broadcasts updated phone-line settings (including per-device role and BT listen-in) to all subscribers. */
  notifySettingsUpdated(settings: PhoneLineLiveSettingsPayload): void {
    if (this.#closed) return;
    const previousLine = this.fullLineDeviceId();
    if (
      settings.fullLineDeviceId !== undefined ||
      settings.outboundCompanionDeviceId !== undefined ||
      settings.defaultOutboundDeviceRole !== undefined
    ) {
      this.configureDevices({
        ...(settings.fullLineDeviceId !== undefined
          ? { fullLineDeviceId: settings.fullLineDeviceId }
          : {}),
        ...(settings.outboundCompanionDeviceId !== undefined
          ? { outboundCompanionDeviceId: settings.outboundCompanionDeviceId }
          : {}),
        ...(settings.defaultOutboundDeviceRole !== undefined
          ? { defaultOutboundDeviceRole: settings.defaultOutboundDeviceRole }
          : {}),
      });
    }
    for (const subscriber of Array.from(this.#subscribers.values())) {
      this.#sendSettings(subscriber, settings);
      if (subscriber.deviceId !== "admin" && this.roleOnCall(subscriber.deviceId) === "disabled")
        this.disconnectDevice(subscriber.deviceId);
    }
    // A phone that has just become the line may be asleep and cannot know it yet.
    const line = this.fullLineDeviceId();
    if (line && line !== previousLine && !this.#subscribers.has(line)) void this.#wake(line);
  }

  #sendSettings(subscriber: Subscriber, settings: PhoneLineLiveSettingsPayload): void {
    const { deviceId } = subscriber;
    subscriber.send(
      formatSseEvent("settings_updated", {
        revision: settings.revision,
        answerRingDelay: this.#picksUp ? settings.answerRingDelay : NEVER_PICKS_UP,
        audioBackend: settings.audioBackend,
        allowBluetoothListenIn: settings.allowBluetoothListenIn ?? false,
        vocalisGatewayHealthy: settings.vocalisGatewayHealthy ?? this.isVocalisGatewayHealthy(),
        deviceRole: deviceId === "admin" ? "full_line" : this.roleOnCall(deviceId),
        timestamp: this.#now().toISOString(),
      }),
    );
  }

  /** Restricts the env-fallback full-line device ID (overridden when DB `fullLineDeviceId` is set). */
  setAuthorizedDeviceId(deviceId: string | null): void {
    this.#envFullLineDeviceId = deviceId?.trim() || null;
    if (
      this.#activeDeviceId &&
      this.#activeDeviceId !== "admin" &&
      this.deviceRole(this.#activeDeviceId) === "disabled"
    ) {
      this.#activeDeviceId = null;
    }
  }

  environmentFullLineDeviceId(): string | null {
    return this.#envFullLineDeviceId;
  }

  /** Effective full-line device ID (DB override, falling back to `OVERSEER_PHONE_LINE_DEVICE_ID`). */
  fullLineDeviceId(): string | null {
    return this.#dbFullLineDeviceId ?? this.#envFullLineDeviceId;
  }

  /** Backward-compatible alias for `fullLineDeviceId()`. */
  authorizedDeviceId(): string | null {
    return this.fullLineDeviceId();
  }

  outboundCompanionDeviceId(): string | null {
    return this.#outboundCompanionDeviceId;
  }

  defaultOutboundDeviceRole(): PhoneLineOutboundDeviceRole {
    return this.#defaultOutboundDeviceRole;
  }

  hasAnyAuthorizedDevice(): boolean {
    return this.fullLineDeviceId() !== null || this.#outboundCompanionDeviceId !== null;
  }

  /** Resolves the configured phone-line role for an enrolled Android device ID. */
  deviceRole(deviceId: string): PhoneLineDeviceRole {
    const fullLine = this.fullLineDeviceId();
    if (fullLine && deviceId === fullLine) return "full_line";
    if (this.#outboundCompanionDeviceId && deviceId === this.#outboundCompanionDeviceId) {
      return "outbound_companion";
    }
    return "disabled";
  }

  /**
   * The role that a phone has on its line right now. Taking it away during a call would cut off the
   * assistant and leave the other side in silence, so a new choice waits for the end of the call.
   */
  roleOnCall(deviceId: string): PhoneLineDeviceRole {
    return this.#rolesOnCall.get(deviceId) ?? this.deviceRole(deviceId);
  }

  /** It is on a call, or may just be placing one. */
  #isOnCall(deviceId: string): boolean {
    return (
      this.isCellularCallInProgress(deviceId) ||
      [...this.#pendingCommands.values()].some((pending) => pending.targetDeviceId === deviceId)
    );
  }

  /** The call that held back a new choice is over, so the phone gets its new role. */
  #followChoice(deviceId: string): void {
    if (this.#isOnCall(deviceId) || !this.#rolesOnCall.delete(deviceId)) return;
    const subscriber = this.#subscribers.get(deviceId);
    const settings = this.#liveSettingsProvider?.();
    if (subscriber && settings) this.#sendSettings(subscriber, settings);
    if (this.deviceRole(deviceId) === "disabled") this.disconnectDevice(deviceId);
    this.#reachChanged();
  }

  /** Explicitly releases the bound first-claim phone-line device slot. */
  clearActiveDevice(): void {
    this.#activeDeviceId = null;
  }

  /** Associates a `phone_call` session with the exact phone-line device that owns it. */
  bindSessionDevice(sessionId: string, deviceId: string | null | undefined): void {
    const trimmedSession = sessionId.trim();
    if (!trimmedSession) return;
    const trimmedDevice = deviceId?.trim() || null;
    if (!trimmedDevice) {
      this.#sessionDevices.delete(trimmedSession);
      return;
    }
    this.#sessionDevices.set(trimmedSession, trimmedDevice);
  }

  /** Returns the pinned owning phone-line device ID for a `phone_call` session, if bound. */
  sessionDeviceId(sessionId: string): string | null {
    return this.#sessionDevices.get(sessionId) ?? null;
  }

  /** Clears a `phone_call` session's owning device binding once the session ends. */
  unbindSessionDevice(sessionId: string): void {
    this.#sessionDevices.delete(sessionId);
  }

  /**
   * Strictly fail-closed device authorization check:
   * Rejects every `device` principal with HTTP 403 unless at least one authorized phone-line
   * device (`fullLineDeviceId` / `OVERSEER_PHONE_LINE_DEVICE_ID` or `outboundCompanionDeviceId`)
   * is explicitly configured AND matches `principal.deviceId`.
   */
  assertDeviceAuthorized(principal: PhoneLinePrincipal): void {
    if (principal.kind === "admin" || this.roleOnCall(principal.deviceId) !== "disabled") return;
    if (!this.hasAnyAuthorizedDevice()) {
      throw new PhoneLineControlError(
        "forbidden",
        "Phone-line control requires an explicitly pinned authorizedDeviceId (OVERSEER_PHONE_LINE_DEVICE_ID).",
        403,
      );
    }
    throw new PhoneLineControlError(
      "forbidden",
      "This Android device is not authorized for phone-line control.",
      403,
    );
  }

  /** Returns the most recently reported authoritative cellular call state for the active line device. */
  currentCallState(deviceId?: string): PhoneLineCallStateEvent | null {
    const resolved = deviceId ?? this.#resolvedLineDeviceId();
    if (!resolved) return null;
    return this.#deviceStates.get(resolved)?.event ?? null;
  }

  /** True when cellular call state is `"dialing"` or `"active"` on the target (or any authorized) device. */
  isCellularCallActive(deviceId?: string): boolean {
    const state = this.currentCallState(deviceId)?.state;
    return state === "active" || state === "dialing";
  }

  /** True when cellular call state is `"ringing"`, `"dialing"`, or `"active"` on the target (or any authorized) device. */
  isCellularCallInProgress(deviceId?: string): boolean {
    const state = this.currentCallState(deviceId)?.state;
    return state === "ringing" || state === "dialing" || state === "active";
  }

  /** True when the phone-line device bound to `sessionId` currently has a dialing or active call. */
  isSessionCallActive(sessionId: string): boolean {
    const bound = this.#sessionDevices.get(sessionId);
    if (bound) {
      const state = this.#deviceStates.get(bound)?.event.state;
      return state === "active" || state === "dialing";
    }
    return this.isCellularCallActive();
  }

  /** Snapshot returned by `GET /v1/phone-line/call-state`. */
  snapshot(forPrincipal?: PhoneLinePrincipal): PhoneLineControlSnapshot {
    if (forPrincipal?.kind === "device") {
      this.assertDeviceAuthorized(forPrincipal);
      const deviceId = forPrincipal.deviceId;
      const connected = this.#reachable(deviceId) !== undefined;
      const entry = this.#deviceStates.get(deviceId);
      return phoneLineControlSnapshotSchema.parse({
        connected,
        deviceId: connected || entry ? deviceId : null,
        callState: entry?.event ?? null,
        updatedAt: entry?.updatedAt ?? null,
      });
    }
    const activeCallDeviceId = this.#deviceIdWithInProgressCall();
    const subscriber =
      (activeCallDeviceId ? this.#subscribers.get(activeCallDeviceId) : undefined) ??
      this.#selectSubscriber();
    const deviceId = activeCallDeviceId ?? subscriber?.deviceId ?? this.#resolvedLineDeviceId();
    const entry = deviceId ? this.#deviceStates.get(deviceId) : undefined;
    return phoneLineControlSnapshotSchema.parse({
      connected: deviceId ? this.#reachable(deviceId) !== undefined : subscriber !== undefined,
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

  /** Tells when a phone comes or goes, and when another phone may have become the line. */
  onReachChange(listener: () => void): () => void {
    this.#reachListeners.add(listener);
    return () => {
      this.#reachListeners.delete(listener);
    };
  }

  /**
   * Anything a phone sends shows that it is there. Once it was gone, only an answer brings its
   * stream back: a phone that returns speaks before it has opened the stream that replaces it.
   */
  heardFrom(deviceId: string): void {
    const subscriber = this.#reachable(deviceId);
    if (subscriber) subscriber.unanswered = 0;
  }

  /** The phone answered something that it got over its stream. */
  #answered(deviceId: string): void {
    const subscriber = this.#subscribers.get(deviceId);
    if (!subscriber) return;
    const wasGone = !this.#reachable(deviceId);
    subscriber.unanswered = 0;
    if (!wasGone) return;
    this.#notifyWakeWaiters();
    this.#reachChanged();
  }

  /** The stream of a phone that is there. A command for a call that is under way goes to any. */
  #reachable(deviceId: string): Subscriber | undefined {
    const subscriber = this.#subscribers.get(deviceId);
    return subscriber && subscriber.unanswered < GONE_AFTER ? subscriber : undefined;
  }

  #reachChanged(): void {
    for (const listener of Array.from(this.#reachListeners)) {
      try {
        listener();
      } catch (error) {
        this.#onError?.(error);
      }
    }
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
    if (
      principal?.kind === "device" &&
      this.roleOnCall(principal.deviceId) === "outbound_companion" &&
      (event.direction === "inbound" || event.state === "ringing")
    ) {
      throw new PhoneLineControlError(
        "forbidden",
        "Outbound companion devices cannot report inbound or ringing call states.",
        403,
      );
    }
    const existingForDevice = this.#deviceStates.get(deviceId)?.event;
    if (isStaleEvent(event, existingForDevice)) {
      return existingForDevice!;
    }

    const updatedAt = this.#now().toISOString();
    const previousForDevice = existingForDevice ?? null;
    this.#deviceStates.set(deviceId, { event, updatedAt });

    const isAuthorizedDevice = deviceId === "admin" || this.roleOnCall(deviceId) !== "disabled";
    if (isAuthorizedDevice) {
      if (callStatePriority(event.state) > 0) {
        this.#activeDeviceId = deviceId;
      } else {
        const otherInProgress = this.#deviceIdWithInProgressCall();
        this.#activeDeviceId =
          otherInProgress && otherInProgress !== deviceId ? otherInProgress : deviceId;
      }
      for (const listener of Array.from(this.#listeners)) {
        try {
          listener(event, previousForDevice);
        } catch (error) {
          this.#onError?.(error);
        }
      }
    }
    // The phone is idle only once it has told the end of its call. The answer to this report still
    // goes to the role that sent it.
    if (event.state === "idle") queueMicrotask(() => this.#followChoice(deviceId));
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
        // One that counted as gone already left before.
        if (this.#reachable(deviceId)) this.#leftAt.set(deviceId, this.#now().toISOString());
        this.#subscribers.delete(deviceId);
        this.#reachChanged();
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const subscriber: Subscriber = {
          id: subscriberId,
          deviceId,
          connectedAtMs: this.#now().getTime(),
          unanswered: 0,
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
        this.#subscribers.set(deviceId, subscriber);
        existing?.close();
        if (
          this.#activeDeviceId === null &&
          (deviceId === "admin" || this.roleOnCall(deviceId) !== "disabled")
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
            if (liveSettings) this.#sendSettings(subscriber, liveSettings);
          } catch (error) {
            this.#onError?.(error);
          }
        }
        const currentVocalisHealth = this.#vocalisHealthProvider?.() ?? this.#vocalisHealth;
        if (currentVocalisHealth) {
          subscriber.send(
            formatSseEvent("vocalis_health", {
              status: currentVocalisHealth.status,
              healthy: currentVocalisHealth.status === "connected",
              timestamp: this.#now().toISOString(),
            }),
          );
        }
        this.#notifyWakeWaiters();
        for (const pending of this.#pendingCommands.values())
          if (pending.targetDeviceId === deviceId) pending.move?.(subscriber);
        this.#reachChanged();

        if (this.#keepaliveIntervalMs > 0) {
          keepalive = setInterval(() => {
            // Whoever listens as the owner need not be a phone that answers.
            if (deviceId === "admin") {
              subscriber.send(": keepalive\n\n");
              return;
            }
            // A phone that lost its network, or was killed without one, never closes the stream,
            // and what is sent to it seems to arrive. Only a word from it shows that it is there.
            const unanswered = subscriber.unanswered + 1;
            const isAsked = unanswered % PING_EVERY === 0;
            // A stream that takes nothing more has ended, and that is told already.
            if (!subscriber.send(isAsked ? formatPing(this.#now()) : ": keepalive\n\n")) return;
            subscriber.unanswered = unanswered;
            // The stream stays: a slow phone needs it for its call, and a gone one opens another.
            if (unanswered === GONE_AFTER) {
              this.#leftAt.set(deviceId, this.#now().toISOString());
              this.#reachChanged();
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
    this.#rolesOnCall.delete(deviceId);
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
          true,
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
    this.#answered(principalDeviceId(principal));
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
    // If it did place a call, that is about to say so.
    if (!ack.ok) this.#followChoice(pending.targetDeviceId);
    return ack;
  }

  /** Dispatches a validated command to the target connected phone-line client and awaits its ack. */
  async dispatchCommand(
    request: PhoneLineCallCommandRequest,
    options: {
      timeoutMs?: number;
      singleAttempt?: boolean;
      /** Whether this command is still wanted. Asked right before every send, also after a wait. */
      beforeSend?: () => boolean;
      /** From here on this phone may have it. */
      onSent?: (deviceId: string) => void;
      targetDeviceRole?: PhoneLineOutboundDeviceRole;
      targetDeviceId?: string;
    } = {},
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
    const reqData = parsedReq.data;
    const role = () =>
      options.targetDeviceRole ??
      (reqData.type === "place_call" ? reqData.targetDeviceRole : undefined) ??
      this.#defaultOutboundDeviceRole;
    const select = () => this.#selectSubscriberForCommand(reqData, options);
    let subscriber = select();
    let waited = false;
    /** Whether the phone opened the stream since this began, so that it surely reads it. */
    let isFresh = false;
    if (!subscriber && !options.singleAttempt && reqData.type === "place_call") {
      const wakeCandidates = this.#resolvePlaceCallTargetIds(role(), options.targetDeviceId).filter(
        (id) => id !== "admin",
      );
      if (wakeCandidates.length > 0) {
        waited = true;
        const before = wakeCandidates.map((id) => this.#subscribers.get(id));
        await this.#wakeAndAwaitSubscriber(wakeCandidates, select);
        subscriber = select();
        // A late answer can bring back a stream that the woken phone is about to replace.
        isFresh = !before.includes(subscriber);
      }
    }
    if (!subscriber) {
      throw phoneOffline();
    }
    const commandId = this.#createCommandId();
    const wireRequest =
      reqData.type === "place_call"
        ? { type: "place_call" as const, phoneNumber: reqData.phoneNumber }
        : reqData;
    const command: PhoneLineCallCommand = phoneLineCallCommandSchema.parse({
      ...wireRequest,
      commandId,
      issuedAt: this.#now().toISOString(),
    });
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutFor(command);

    // A call that rings is often what brought the phone back, and it goes first.
    const assertLineFree = ({ deviceId }: Subscriber) => {
      const isInbound = this.currentCallState(deviceId)?.direction === "inbound";
      if (isInbound && this.isCellularCallInProgress(deviceId))
        throw new PhoneLineControlError("line_busy", "The phone is taking an incoming call.", 409);
    };
    // The last question before a send. Once it is answered with yes, the command goes out.
    const assertWanted = () => {
      if (options.beforeSend && !options.beforeSend())
        throw new PhoneLineControlError("withdrawn", "Command no longer authorized.", 409);
    };
    const isTarget = (id: string) =>
      this.#resolvePlaceCallTargetIds(role(), options.targetDeviceId).includes(id);
    // The phone takes a command ID once, however often it gets it. One that is in a call already
    // may have it, and then only its answer is missing.
    const mayMove =
      reqData.type === "place_call" && !options.singleAttempt && subscriber.deviceId !== "admin"
        ? ({ deviceId }: Subscriber) => {
            if (!isTarget(deviceId) || this.isCellularCallInProgress(deviceId)) return false;
            if (options.beforeSend?.() === false) return false;
            return (isFresh = true);
          }
        : undefined;
    if (waited) assertLineFree(subscriber);
    assertWanted();
    try {
      return await this.#sendAndAwaitAck(subscriber, command, timeoutMs, options.onSent, mayMove);
    } catch (error) {
      const canRetryStaleSocket =
        reqData.type === "place_call" &&
        !options.singleAttempt &&
        !isFresh &&
        !this.#closed &&
        subscriber.deviceId !== "admin" &&
        (waited || this.#wakeDevice !== null) &&
        error instanceof PhoneLineControlError &&
        (error.code === "command_timeout" || error.code === "device_offline");
      if (!canRetryStaleSocket) {
        throw error;
      }

      const staleDeviceId = subscriber.deviceId;
      const current = this.#subscribers.get(staleDeviceId);
      if (current?.id === subscriber.id) {
        current.close();
        this.#subscribers.delete(staleDeviceId);
      }

      // Wake the SAME target device and retry ONCE with the identical commandId
      // (idempotent via Android PhoneLineDaemonTransport's seenCommands dedup).
      const refreshed = await this.#wakeAndAwaitSubscriber([staleDeviceId], () =>
        isTarget(staleDeviceId) ? this.#reachable(staleDeviceId) : undefined,
      );
      if (!refreshed) throw error;
      try {
        assertLineFree(refreshed);
        assertWanted();
        const ack = await this.#sendAndAwaitAck(
          refreshed,
          command,
          timeoutMs,
          options.onSent,
          mayMove,
        );
        if (ack.ok || !error.sent) return ack;
      } catch (retryError) {
        if (!error.sent) throw retryError;
      }
      // A failed or refused retry cannot undo a first send whose acknowledgment was lost.
      throw error;
    }
  }

  #sendAndAwaitAck(
    subscriber: Subscriber,
    command: PhoneLineCallCommand,
    timeoutMs: number,
    onSent?: (deviceId: string) => void,
    mayMove?: (next: Subscriber) => boolean,
  ): Promise<PhoneLineCallCommandAck> {
    const commandId = command.commandId;
    const event = formatSseEvent("command", command, commandId);
    return new Promise<PhoneLineCallCommandAck>((resolve, reject) => {
      const rejectUnconfirmed = () =>
        reject(
          new PhoneLineControlError(
            "command_timeout",
            `Timed out waiting for phone-line ack for ${command.type} (${commandId}).`,
            504,
            true,
          ),
        );
      const startTimer = () => {
        const timer = setTimeout(() => {
          this.#pendingCommands.delete(commandId);
          rejectUnconfirmed();
        }, timeoutMs);
        unrefTimer(timer);
        return timer;
      };
      const pending: PendingCommand = {
        commandId,
        targetDeviceId: subscriber.deviceId,
        resolve,
        reject,
        timer: startTimer(),
        move: (next) => {
          if (!mayMove?.(next) || !next.send(event)) return;
          clearTimeout(pending.timer);
          pending.timer = startTimer();
          // A refusal now cannot undo the first send. An app that restarted knows nothing of it.
          pending.resolve = (ack) => (ack.ok ? resolve(ack) : rejectUnconfirmed());
          onSent?.(next.deviceId);
        },
      };
      this.#pendingCommands.set(commandId, pending);

      const sent = subscriber.send(event);
      if (sent) onSent?.(subscriber.deviceId);
      else {
        clearTimeout(pending.timer);
        this.#pendingCommands.delete(commandId);
        reject(phoneOffline());
      }
    });
  }

  /** Wakes the phone that would place a call. Tells whether it is connected before the wait ends. */
  async wakeLine(role?: PhoneLineOutboundDeviceRole): Promise<boolean> {
    const targets = () => this.#resolvePlaceCallTargetIds(role ?? this.#defaultOutboundDeviceRole);
    const find = () =>
      targets()
        .map((id) => this.#reachable(id))
        .find(Boolean);
    if (find()) return true;
    const phones = targets().filter((id) => id !== "admin");
    return (await this.#wakeAndAwaitSubscriber(phones, find)) !== undefined;
  }

  /** Since when no phone that would place a call is connected. Undefined while one is. */
  lineAwaySince(role = this.#defaultOutboundDeviceRole): string | undefined {
    const phones = this.#resolvePlaceCallTargetIds(role);
    if (phones.some((id) => this.#reachable(id))) return;
    const left = phones.flatMap((id) => this.#leftAt.get(id) ?? []);
    return left.toSorted().at(-1) ?? this.#startedAt;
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

  endCallCommand(
    options: { callId?: string; reason?: string; timeoutMs?: number; targetDeviceId?: string } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "end_call",
        ...(options.callId ? { callId: options.callId } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
      },
      {
        timeoutMs: options.timeoutMs,
        ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
      },
    );
  }

  takeOverCall(
    options: { callId?: string; reason?: string; timeoutMs?: number; targetDeviceId?: string } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "take_over",
        ...(options.callId ? { callId: options.callId } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
      },
      {
        timeoutMs: options.timeoutMs,
        ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
      },
    );
  }

  placeCall(
    phoneNumber: string,
    options: {
      timeoutMs?: number;
      singleAttempt?: boolean;
      /** Whether this command is still wanted. Asked right before every send, also after a wait. */
      beforeSend?: () => boolean;
      /** From here on this phone may have it. */
      onSent?: (deviceId: string) => void;
      targetDeviceRole?: PhoneLineOutboundDeviceRole;
      targetDeviceId?: string;
    } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "place_call",
        phoneNumber,
        ...(options.targetDeviceRole ? { targetDeviceRole: options.targetDeviceRole } : {}),
      },
      {
        timeoutMs: options.timeoutMs,
        singleAttempt: options.singleAttempt,
        beforeSend: options.beforeSend,
        onSent: options.onSent,
        targetDeviceRole: options.targetDeviceRole,
        targetDeviceId: options.targetDeviceId,
      },
    );
  }

  sendDtmfCommand(
    digits: string,
    options: {
      callId?: string;
      pauseMs?: number;
      sendAs?: "audio_tone";
      timeoutMs?: number;
      targetDeviceId?: string;
    } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "send_dtmf",
        digits,
        ...(options.callId ? { callId: options.callId } : {}),
        ...(options.pauseMs !== undefined ? { pauseMs: options.pauseMs } : {}),
        ...(options.sendAs ? { sendAs: options.sendAs } : {}),
      },
      {
        timeoutMs: options.timeoutMs,
        ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
      },
    );
  }

  routeAudio(
    route: PhoneLineTargetAudioRoute = "usb_headset",
    options: { timeoutMs?: number; targetDeviceId?: string } = {},
  ) {
    return this.dispatchCommand(
      {
        type: "route_audio",
        route,
      },
      {
        timeoutMs: options.timeoutMs,
        ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
      },
    );
  }

  /**
   * Returns a `PhoneCallControlAdapter` pinned to the device bound to `sessionId` (or dynamically
   * resolving via `sessionDeviceId(sessionId)` if bound later).
   */
  forSession(sessionId: string): PhoneCallControlAdapter {
    const pinned = this.#sessionDevices.get(sessionId);
    return this.asPhoneCallControlAdapter(pinned ? { targetDeviceId: pinned } : {});
  }

  /**
   * Adapts this bridge to `PhoneCallControlAdapter` (from `phone-call-tools.ts`) so
   * `end_phone_call` and `send_dtmf` forward directly to the owning phone-line device and await acks.
   *
   * Security isolation: when `options.targetDeviceId` is set or `sessionId` has a bound device via
   * `bindSessionDevice()`, commands NEVER fall back to another configured phone-line device.
   */
  asPhoneCallControlAdapter(options: { targetDeviceId?: string } = {}): PhoneCallControlAdapter {
    const resolveTargetDevice = (
      sessionId: string,
    ): { deviceId: string | null; strict: boolean } => {
      const pinned = options.targetDeviceId?.trim() || this.#sessionDevices.get(sessionId) || null;
      if (pinned) {
        return { deviceId: pinned, strict: true };
      }
      const fallback =
        this.#deviceIdWithInProgressCall() ??
        this.#selectSubscriber()?.deviceId ??
        this.#resolvedLineDeviceId();
      return { deviceId: fallback, strict: false };
    };
    const callOn = (deviceId: string | null) =>
      deviceId ? this.#deviceStates.get(deviceId)?.event : undefined;
    const hasEnded = (current: ReturnType<typeof callOn>) =>
      current?.state === "idle" || current?.state === "ended";
    return {
      callId: (sessionId) => callOn(resolveTargetDevice(sessionId).deviceId)?.callId ?? undefined,
      isOver: (sessionId) => hasEnded(callOn(resolveTargetDevice(sessionId).deviceId)),
      endCall: async ({ sessionId, reason, callId }) => {
        const { deviceId: targetDeviceId, strict } = resolveTargetDevice(sessionId);
        const current = callOn(targetDeviceId);
        if (hasEnded(current)) return;
        const onLine = current?.callId;
        if (onLine && callId !== undefined && onLine !== callId) {
          // It has turned up since, and may be another call.
          if (callId === null) throw new Error("Nobody can tell which call this is.");
          // Theirs has ended, and somebody else is on the line.
          return;
        }
        if (strict && !current && (!targetDeviceId || !this.#subscribers.has(targetDeviceId))) {
          throw phoneOffline();
        }
        const ack = await this.endCallCommand({
          callId: callId ?? onLine ?? undefined,
          reason,
          ...(targetDeviceId ? { targetDeviceId } : {}),
        });
        if (!ack.ok) {
          throw new Error(ack.error ?? "Phone-line end_call command was rejected.");
        }
      },
      sendDtmf: async ({ sessionId, digits, pauseMs, sendAs }) => {
        if (!PHONE_LINE_DTMF_PATTERN.test(digits)) {
          throw new Error("Invalid DTMF digit sequence.");
        }
        const { deviceId: targetDeviceId, strict } = resolveTargetDevice(sessionId);
        const current = callOn(targetDeviceId);
        if (current && current.state !== "active" && current.state !== "dialing") {
          throw new Error(`Cannot send DTMF while cellular call state is ${current.state}.`);
        }
        if (strict && !current && (!targetDeviceId || !this.#subscribers.has(targetDeviceId))) {
          throw phoneOffline();
        }
        const ack = await this.sendDtmfCommand(digits, {
          callId: current?.callId ?? undefined,
          pauseMs,
          sendAs,
          ...(targetDeviceId ? { targetDeviceId } : {}),
        });
        if (!ack.ok) {
          throw new Error(ack.error ?? "Phone-line send_dtmf command was rejected.");
        }
        return ack.dtmfSentAs ? { sentAs: ack.dtmfSentAs } : undefined;
      },
    };
  }

  /** Closes all active SSE subscribers and rejects any pending command waits. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#sessionDevices.clear();
    this.#rolesOnCall.clear();
    for (const waiter of Array.from(this.#wakeWaiters)) {
      clearTimeout(waiter.timer);
      this.#wakeWaiters.delete(waiter);
      waiter.resolve(undefined);
    }
    for (const subscriber of Array.from(this.#subscribers.values())) {
      subscriber.close();
    }
    this.#subscribers.clear();
    for (const [commandId, pending] of this.#pendingCommands) {
      clearTimeout(pending.timer);
      this.#pendingCommands.delete(commandId);
      pending.reject(
        new PhoneLineControlError("unavailable", "Phone-line control bridge closed.", 503, true),
      );
    }
    this.#listeners.clear();
    this.#reachListeners.clear();
  }

  #authorizedDeviceIds(): string[] {
    const ids: string[] = [];
    const fullLine = this.fullLineDeviceId();
    if (fullLine) ids.push(fullLine);
    if (this.#outboundCompanionDeviceId && !ids.includes(this.#outboundCompanionDeviceId)) {
      ids.push(this.#outboundCompanionDeviceId);
    }
    for (const id of this.#rolesOnCall.keys()) if (!ids.includes(id)) ids.push(id);
    return ids;
  }

  #deviceIdWithInProgressCall(): string | null {
    const candidates = [...this.#authorizedDeviceIds(), "admin"];
    if (this.#activeDeviceId && candidates.includes(this.#activeDeviceId)) {
      const state = this.#deviceStates.get(this.#activeDeviceId)?.event.state;
      if (state === "active" || state === "dialing" || state === "ringing") {
        return this.#activeDeviceId;
      }
    }
    let bestId: string | null = null;
    let bestRank = 0;
    for (const id of candidates) {
      const score = callStatePriority(this.#deviceStates.get(id)?.event.state);
      if (score > bestRank) {
        bestRank = score;
        bestId = id;
      }
    }
    return bestId;
  }

  #deviceIdForCallId(callId: string | undefined): string | null {
    if (!callId) return null;
    for (const id of [...this.#authorizedDeviceIds(), "admin"]) {
      if (this.#deviceStates.get(id)?.event.callId === callId) {
        return id;
      }
    }
    return null;
  }

  #resolvedLineDeviceId(): string | null {
    const inProgress = this.#deviceIdWithInProgressCall();
    if (inProgress) return inProgress;
    if (
      this.#activeDeviceId &&
      (this.#activeDeviceId === "admin" || this.roleOnCall(this.#activeDeviceId) !== "disabled")
    ) {
      return this.#activeDeviceId;
    }
    const fullLine = this.fullLineDeviceId();
    if (fullLine) return fullLine;
    if (this.#outboundCompanionDeviceId) return this.#outboundCompanionDeviceId;
    return null;
  }

  #resolvePlaceCallTargetIds(
    role: PhoneLineOutboundDeviceRole,
    explicitDeviceId?: string,
  ): string[] {
    if (explicitDeviceId) {
      const trimmed = explicitDeviceId.trim();
      if (trimmed === "admin" || this.deviceRole(trimmed) !== "disabled") {
        return [trimmed];
      }
      return [];
    }
    const fullLine = this.fullLineDeviceId();
    const companion = this.#outboundCompanionDeviceId;
    if (role === "full_line") {
      return fullLine ? [fullLine, "admin"] : ["admin"];
    }
    if (role === "outbound_companion") {
      return companion ? [companion, "admin"] : ["admin"];
    }
    const ids: string[] = [];
    if (fullLine) ids.push(fullLine);
    if (companion && !ids.includes(companion)) ids.push(companion);
    ids.push("admin");
    return ids;
  }

  #selectSubscriberForCommand(
    request: PhoneLineCallCommandRequest,
    options: { targetDeviceRole?: PhoneLineOutboundDeviceRole; targetDeviceId?: string },
  ): Subscriber | undefined {
    if (options.targetDeviceId) {
      const trimmed = options.targetDeviceId.trim();
      const isNewCall = request.type === "place_call";
      const role = isNewCall ? this.deviceRole(trimmed) : this.roleOnCall(trimmed);
      if (trimmed !== "admin" && role === "disabled") return undefined;
      return isNewCall ? this.#reachable(trimmed) : this.#subscribers.get(trimmed);
    }
    if (request.type === "place_call") {
      const role =
        options.targetDeviceRole ?? request.targetDeviceRole ?? this.#defaultOutboundDeviceRole;
      for (const id of this.#resolvePlaceCallTargetIds(role)) {
        const sub = this.#reachable(id);
        if (sub) return sub;
      }
      return undefined;
    }
    if (request.type === "answer") {
      // Never route inbound call answers to an outbound-only companion phone.
      const lines = this.#authorizedDeviceIds().filter((id) => this.roleOnCall(id) === "full_line");
      const line = lines.find((id) => this.isCellularCallInProgress(id)) ?? lines[0];
      return (line && this.#subscribers.get(line)) || this.#subscribers.get("admin");
    }
    const callId = "callId" in request ? request.callId : undefined;
    const byCallId = this.#deviceIdForCallId(callId);
    if (byCallId) {
      const sub = this.#subscribers.get(byCallId);
      if (sub) return sub;
    }
    const inProgress = this.#deviceIdWithInProgressCall();
    if (inProgress) {
      const sub = this.#subscribers.get(inProgress);
      if (sub) return sub;
    }
    return this.#selectSubscriber();
  }

  /**
   * Strict fail-closed command target selection:
   * - Routes ONLY to explicitly authorized `full_line` or `outbound_companion` devices (or `admin`).
   * - Never routes to any unpinned Android device.
   */
  #selectSubscriber(): Subscriber | undefined {
    const ids = [...this.#authorizedDeviceIds(), "admin"];
    for (const id of ids) {
      const sub = this.#reachable(id);
      if (sub) return sub;
    }
    return ids.map((id) => this.#subscribers.get(id)).find(Boolean);
  }

  #notifyWakeWaiters(): void {
    for (const waiter of Array.from(this.#wakeWaiters)) {
      const subscriber = waiter.find();
      if (!subscriber) continue;
      clearTimeout(waiter.timer);
      this.#wakeWaiters.delete(waiter);
      waiter.resolve(subscriber);
    }
  }

  async #wake(deviceId: string): Promise<void> {
    try {
      await this.#wakeDevice?.(deviceId);
    } catch (error) {
      this.#onError?.(error);
    }
  }

  /** Waits until `find` has a phone. Wakes these, except those that somebody already waits for. */
  #wakeAndAwaitSubscriber(
    phones: readonly string[],
    find: () => Subscriber | undefined,
  ): Promise<Subscriber | undefined> {
    if (this.#closed || phones.length === 0) return Promise.resolve(undefined);
    const connected = find();
    if (connected) return Promise.resolve(connected);
    const waking = new Set([...this.#wakeWaiters].flatMap((waiter) => waiter.woken));
    const { promise, resolve } = Promise.withResolvers<Subscriber | undefined>();
    const waiter: WakeWaiter = {
      find,
      woken: phones,
      resolve,
      timer: setTimeout(() => {
        this.#wakeWaiters.delete(waiter);
        resolve(undefined);
      }, this.#wakeWaitMs),
    };
    unrefTimer(waiter.timer);
    this.#wakeWaiters.add(waiter);
    for (const id of phones) if (!waking.has(id)) void this.#wake(id);
    return promise;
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

const PHONE_REPORTS = {
  "/v1/phone-line/device-health": "reported",
  "/v1/phone-line/alerts": "alerted",
  "/v1/phone-line/call-metrics": "measured",
} as const;
type PhoneReport = (typeof PHONE_REPORTS)[keyof typeof PHONE_REPORTS];
const phoneReport = (path: string): PhoneReport | undefined =>
  Object.hasOwn(PHONE_REPORTS, path)
    ? PHONE_REPORTS[path as keyof typeof PHONE_REPORTS]
    : undefined;

export type PhoneLineControlRouteOptions = {
  principal: PhoneLinePrincipal;
  disableRequestTimeout?: () => void;
  /** Takes what a phone says of itself and of its calls. */
  phones?: { [part in PhoneReport]: (deviceId: string, body: unknown) => void };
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
    path !== "/v1/phone-line/commands" &&
    !phoneReport(path)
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

    const report = phoneReport(path);
    if (report) {
      if (request.method !== "POST")
        return errorResponse("method_not_allowed", "Unsupported phone report.", 405);
      const { principal, phones } = options;
      bridge.assertDeviceAuthorized(principal);
      if (principal.kind !== "device" || !phones)
        return errorResponse("forbidden", "Only a phone reports how it is.", 403);
      const body = await readBoundedJson(request, MAX_PHONE_LINE_BODY_BYTES);
      phones[report](principal.deviceId, body);
      return jsonResponse({ ok: true });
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
      const ack = await bridge.dispatchCommand(parsed.data, {
        beforeSend: () => !request.signal.aborted,
      });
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
