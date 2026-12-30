import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import {
  phoneLineCallCommandAckSchema,
  phoneLineCallCommandSchema,
  phoneLineCallStateEventSchema,
  phoneLineDeviceHealthSchema,
  type PhoneLineAudioBackend,
  type PhoneLineCallCommand,
  type PhoneLineCallCommandAck,
  type PhoneLineCallStateEvent,
  type PhoneLineDeviceHealth,
  type PhoneLineDeviceRole,
  type PhoneLineDtmfSentAs,
  type PhoneLineNativeAudioMode,
  type PhoneLineNativeAudioTxStrategy,
  type PhoneLineSettings,
  type PhoneLineTargetAudioRoute,
} from "@overseer/protocol";

export type DialerRoleStatus = {
  available: boolean;
  held: boolean;
  inCallServiceBound: boolean;
  defaultDialerPackage?: string | null;
};

export type PhonePermissionsStatus = {
  readPhoneState: boolean;
  callPhone: boolean;
  answerPhoneCalls: boolean;
  readCallLog: boolean;
};

export type AutoAnswerStatus = {
  enabled: boolean;
  answerRingDelay: number;
  delayMs: number;
  pendingCallId?: string | null;
};

export type NativeAudioStatus = {
  mode: PhoneLineNativeAudioMode;
  available: boolean;
  active: boolean;
  reason: string | null;
  txStrategy: PhoneLineNativeAudioTxStrategy | null;
  shizukuRunning: boolean;
  shizukuPermissionGranted: boolean;
  hasTelephonyDevices: boolean;
  audioBackend: PhoneLineAudioBackend;
};

export type CompanionModeStatus = {
  companionModeEnabled: boolean;
  deviceRole: PhoneLineDeviceRole;
  allowBluetoothListenIn: boolean;
  activeCompanionCall: boolean;
  activeCompanionCallId: string | null;
  /** Chosen during a call, and taken once that is over. */
  waitingDeviceRole?: PhoneLineDeviceRole | null;
};

export type NativePhoneLineCommandOutcome = {
  ok: boolean;
  callId?: string;
  error?: string;
  dtmfDigitsSent?: string;
  dtmfSentAs?: PhoneLineDtmfSentAs;
  timestamp?: string;
};

export type CommandStreamStatusEvent = {
  state: "connected" | "closed" | "error";
  reason?: string;
};

export type NativePhoneLineControlPlugin = {
  getDialerRoleStatus(): Promise<DialerRoleStatus>;
  requestDialerRole(): Promise<DialerRoleStatus>;
  openDefaultAppsSettings(): Promise<DialerRoleStatus>;
  getPhonePermissionsStatus(): Promise<PhonePermissionsStatus>;
  requestPhonePermissions(): Promise<PhonePermissionsStatus>;
  getCallState(): Promise<PhoneLineCallStateEvent>;
  configureAutoAnswer(options: {
    enabled: boolean;
    answerRingDelay: number;
  }): Promise<AutoAnswerStatus>;
  getNativeAudioStatus?(): Promise<NativeAudioStatus>;
  requestShizukuPermission?(): Promise<NativeAudioStatus>;
  openShizuku(): Promise<void>;
  openAirplaneModeSettings(): Promise<void>;
  getDeviceHealth(): Promise<unknown>;
  configureAudioBackend?(options: { backend: PhoneLineAudioBackend }): Promise<NativeAudioStatus>;
  getCompanionStatus?(): Promise<CompanionModeStatus>;
  followDeviceRole(options: { role: PhoneLineDeviceRole }): Promise<CompanionModeStatus>;
  configureAllowBluetoothListenIn?(options: {
    allow: boolean;
  }): Promise<{ allowBluetoothListenIn: boolean }>;
  takeOverCall?(options?: {
    callId?: string;
    reason?: string;
  }): Promise<NativePhoneLineCommandOutcome>;
  answer(options?: { callId?: string }): Promise<NativePhoneLineCommandOutcome>;
  endCall(options?: { callId?: string; reason?: string }): Promise<NativePhoneLineCommandOutcome>;
  placeCall(options: { phoneNumber: string }): Promise<NativePhoneLineCommandOutcome>;
  sendDtmf(options: {
    callId?: string;
    digits: string;
    pauseMs?: number;
    sendAs?: "audio_tone";
  }): Promise<NativePhoneLineCommandOutcome>;
  routeAudioToUsbHeadset(options?: {
    route?: PhoneLineTargetAudioRoute;
  }): Promise<NativePhoneLineCommandOutcome>;
  postCallStateToDaemon(state: PhoneLineCallStateEvent): Promise<unknown>;
  postCommandAckToDaemon(ack: PhoneLineCallCommandAck): Promise<unknown>;
  connectCommandStream(): Promise<{ started: boolean; nativeManaged?: boolean }>;
  disconnectCommandStream(): Promise<{ stopped: boolean }>;
  addListener(
    eventName: "callStateChanged",
    listener: (event: PhoneLineCallStateEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "daemonCommand",
    listener: (event: unknown) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "commandStreamStatus",
    listener: (event: CommandStreamStatusEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "dialerRoleChanged",
    listener: (event: DialerRoleStatus) => void,
  ): Promise<PluginListenerHandle>;
};

const nativePhoneLineBridge = registerPlugin<NativePhoneLineControlPlugin>("PhoneLineControl");

export type PhoneLineBridgeConnectionState =
  | "stopped"
  | "connecting"
  | "connected"
  | "local_failsafe";

export type PhoneLineBridgeStatus = {
  connectionState: PhoneLineBridgeConnectionState;
  lastError: string | null;
  callState: PhoneLineCallStateEvent | null;
  reconnectAttempt: number;
};

export type PhoneLineControllerOptions = {
  plugin?: NativePhoneLineControlPlugin;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  now?: () => Date;
  onStatusChange?: (status: PhoneLineBridgeStatus) => void;
  onError?: (error: unknown) => void;
};

const DEFAULT_INITIAL_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 15_000;
const MAX_ACK_ERROR_LENGTH = 512;
const MAX_SEEN_COMMAND_IDS = 256;

function sanitizeAckError(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  const cleaned = text
    .replace(/[\r\n\0\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, MAX_ACK_ERROR_LENGTH)
    .trim();
  return cleaned || "Native phone-line command failed";
}

function isTerminalStreamError(reason: string | undefined): boolean {
  if (!reason) return false;
  return (
    reason === "HTTP_401" ||
    reason === "HTTP_403" ||
    reason === "DIALER_ROLE_REQUIRED" ||
    reason.includes("HTTP_401") ||
    reason.includes("HTTP_403") ||
    reason.includes("Enrollment is required")
  );
}

/**
 * TypeScript controller bridging Android's native `PhoneLineControl` Capacitor plugin with
 * Overseer daemon `/v1/phone-line/call-state` and `/v1/phone-line/commands/*`.
 *
 * - Automatically avoids duplicate call-state POSTs when native `PhoneLineDaemonTransport`
 *   reports `nativeManaged: true`.
 * - Retries transient call-state upload failures with bounded exponential backoff while retaining
 *   the latest unsent snapshot.
 * - Re-syncs auto-answer settings immediately whenever `ROLE_DIALER` is newly granted.
 * - Deduplicates inbound `commandId`s and falls back to `"local_failsafe"` without ever
 *   disrupting native `PhoneLineInCallService` or `PhoneLineInCallActivity`.
 */
export class PhoneLineController {
  readonly #plugin: NativePhoneLineControlPlugin;
  readonly #initialReconnectDelayMs: number;
  readonly #maxReconnectDelayMs: number;
  readonly #now: () => Date;
  readonly #onStatusChange?: (status: PhoneLineBridgeStatus) => void;
  readonly #onError?: (error: unknown) => void;

  #handles: PluginListenerHandle[] = [];
  #started = false;
  #startEpoch = 0;
  #streamConnected = false;
  #nativeManagedUploads = false;
  #connectionState: PhoneLineBridgeConnectionState = "stopped";
  #lastError: string | null = null;
  #lastCallState: PhoneLineCallStateEvent | null = null;
  #lastSyncedSettings:
    | (Pick<PhoneLineSettings, "answerRingDelay"> &
        Partial<Pick<PhoneLineSettings, "audioBackend" | "allowBluetoothListenIn">>)
    | null = null;
  #reconnectAttempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  #pendingStateUpload: PhoneLineCallStateEvent | null = null;
  #uploadingState = false;
  #stateUploadRetryAttempt = 0;
  #stateUploadRetryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #seenCommands = new Map<string, PhoneLineCallCommandAck | null>();

  constructor(options: PhoneLineControllerOptions = {}) {
    this.#plugin = options.plugin ?? nativePhoneLineBridge;
    this.#initialReconnectDelayMs = options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_MS;
    this.#maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#onStatusChange = options.onStatusChange;
    this.#onError = options.onError;
  }

  status(): PhoneLineBridgeStatus {
    return {
      connectionState: this.#connectionState,
      lastError: this.#lastError,
      callState: this.#lastCallState,
      reconnectAttempt: this.#reconnectAttempt,
    };
  }

  getDialerRoleStatus(): Promise<DialerRoleStatus> {
    return this.#plugin.getDialerRoleStatus();
  }

  async requestDialerRole(): Promise<DialerRoleStatus> {
    const status = await this.#plugin.requestDialerRole();
    await this.#applyDialerRoleChange(status);
    return status;
  }

  openDefaultAppsSettings(): Promise<DialerRoleStatus> {
    return this.#plugin.openDefaultAppsSettings();
  }

  getPhonePermissionsStatus(): Promise<PhonePermissionsStatus> {
    return this.#plugin.getPhonePermissionsStatus();
  }

  requestPhonePermissions(): Promise<PhonePermissionsStatus> {
    return this.#plugin.requestPhonePermissions();
  }

  getNativeAudioStatus(): Promise<NativeAudioStatus | null> {
    if (!this.#plugin.getNativeAudioStatus) return Promise.resolve(null);
    return this.#plugin.getNativeAudioStatus();
  }

  requestShizukuPermission(): Promise<NativeAudioStatus | null> {
    if (!this.#plugin.requestShizukuPermission) return Promise.resolve(null);
    return this.#plugin.requestShizukuPermission();
  }

  openShizuku(): Promise<void> {
    return this.#plugin.openShizuku();
  }

  openAirplaneModeSettings(): Promise<void> {
    return this.#plugin.openAirplaneModeSettings();
  }

  /** What the phone itself checks before it places a call. */
  async getDeviceHealth(): Promise<PhoneLineDeviceHealth> {
    return phoneLineDeviceHealthSchema.parse(await this.#plugin.getDeviceHealth());
  }

  configureAudioBackend(backend: PhoneLineAudioBackend): Promise<NativeAudioStatus | null> {
    if (!this.#plugin.configureAudioBackend) return Promise.resolve(null);
    return this.#plugin.configureAudioBackend({ backend });
  }

  getCompanionStatus(): Promise<CompanionModeStatus | null> {
    if (!this.#plugin.getCompanionStatus) return Promise.resolve(null);
    return this.#plugin.getCompanionStatus();
  }

  async followDeviceRole(deviceRole: PhoneLineDeviceRole): Promise<CompanionModeStatus> {
    const status = await this.#plugin.followDeviceRole({ role: deviceRole });
    const role = await this.#plugin.getDialerRoleStatus().catch(() => ({
      available: false,
      held: false,
      inCallServiceBound: false,
    }));
    await this.#applyDialerRoleChange(role, status);
    return status;
  }

  configureAllowBluetoothListenIn(
    allow: boolean,
  ): Promise<{ allowBluetoothListenIn: boolean } | null> {
    if (!this.#plugin.configureAllowBluetoothListenIn) return Promise.resolve(null);
    return this.#plugin.configureAllowBluetoothListenIn({ allow });
  }

  takeOverCall(options?: {
    callId?: string;
    reason?: string;
  }): Promise<NativePhoneLineCommandOutcome> {
    if (!this.#plugin.takeOverCall) {
      return Promise.resolve({
        ok: false,
        error: "Take over is not supported on this Android plugin version.",
      });
    }
    return this.#plugin.takeOverCall(options);
  }

  /**
   * Re-checks `ROLE_DIALER` and Outbound Companion status (e.g. after returning from Android
   * Default Apps settings or role prompt), starts/stops the bridge accordingly, and immediately
   * re-syncs auto-answer and Bluetooth listen-in settings.
   */
  async refreshRoleAndSync(
    settings?: Pick<PhoneLineSettings, "answerRingDelay"> &
      Partial<Pick<PhoneLineSettings, "audioBackend" | "allowBluetoothListenIn">>,
  ): Promise<DialerRoleStatus> {
    if (settings) {
      this.#lastSyncedSettings = {
        answerRingDelay: settings.answerRingDelay,
        ...(settings.audioBackend ? { audioBackend: settings.audioBackend } : {}),
        ...(settings.allowBluetoothListenIn !== undefined
          ? { allowBluetoothListenIn: settings.allowBluetoothListenIn }
          : {}),
      };
      if (settings.audioBackend && this.#plugin.configureAudioBackend) {
        await this.#plugin
          .configureAudioBackend({ backend: settings.audioBackend })
          .catch((error) => this.#onError?.(error));
      }
      if (
        settings.allowBluetoothListenIn !== undefined &&
        this.#plugin.configureAllowBluetoothListenIn
      ) {
        await this.#plugin
          .configureAllowBluetoothListenIn({ allow: settings.allowBluetoothListenIn })
          .catch((error) => this.#onError?.(error));
      }
    }
    const [role, companion] = await Promise.all([
      this.#plugin.getDialerRoleStatus(),
      this.#plugin.getCompanionStatus
        ? this.#plugin.getCompanionStatus().catch(() => null)
        : Promise.resolve(null),
    ]);
    await this.#applyDialerRoleChange(role, companion);
    return role;
  }

  async syncSettings(
    settings: Pick<PhoneLineSettings, "answerRingDelay"> &
      Partial<Pick<PhoneLineSettings, "audioBackend" | "allowBluetoothListenIn">>,
    options: { enabled?: boolean } = {},
  ): Promise<AutoAnswerStatus> {
    this.#lastSyncedSettings = {
      answerRingDelay: settings.answerRingDelay,
      ...(settings.audioBackend ? { audioBackend: settings.audioBackend } : {}),
      ...(settings.allowBluetoothListenIn !== undefined
        ? { allowBluetoothListenIn: settings.allowBluetoothListenIn }
        : {}),
    };
    if (settings.audioBackend && this.#plugin.configureAudioBackend) {
      await this.#plugin
        .configureAudioBackend({ backend: settings.audioBackend })
        .catch((error) => this.#onError?.(error));
    }
    if (
      settings.allowBluetoothListenIn !== undefined &&
      this.#plugin.configureAllowBluetoothListenIn
    ) {
      await this.#plugin
        .configureAllowBluetoothListenIn({ allow: settings.allowBluetoothListenIn })
        .catch((error) => this.#onError?.(error));
    }
    const role = await this.#plugin.getDialerRoleStatus().catch(() => ({
      available: false,
      held: false,
      inCallServiceBound: false,
    }));
    const enabled = options.enabled ?? (role.held && settings.answerRingDelay > 0);
    return await this.#plugin.configureAutoAnswer({
      enabled: enabled && settings.answerRingDelay > 0,
      answerRingDelay: settings.answerRingDelay,
    });
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    const epoch = ++this.#startEpoch;
    this.#reconnectAttempt = 0;
    this.#stateUploadRetryAttempt = 0;
    this.#streamConnected = false;
    this.#nativeManagedUploads = false;
    this.#setStatus("connecting", null);

    const handles = await Promise.all([
      this.#plugin.addListener("callStateChanged", (event) => {
        this.#handleNativeCallState(event);
      }),
      this.#plugin.addListener("daemonCommand", (rawCommand) => {
        void this.#handleDaemonCommand(rawCommand);
      }),
      this.#plugin.addListener("commandStreamStatus", (event) => {
        this.#handleStreamStatus(event);
      }),
      this.#plugin.addListener("dialerRoleChanged", (role) => {
        void this.#applyDialerRoleChange(role);
      }),
    ]);

    // Guard against concurrent stop() while addListener promises were in flight.
    if (!this.#started || this.#startEpoch !== epoch) {
      await Promise.allSettled(handles.map((handle) => handle.remove()));
      return;
    }
    this.#handles = handles;

    await this.#connectStream();
    if (!this.#started || this.#startEpoch !== epoch) return;

    try {
      const initial = await this.#plugin.getCallState();
      if (!this.#started || this.#startEpoch !== epoch) return;
      this.#handleNativeCallState(initial);
    } catch (error) {
      this.#onError?.(error);
    }
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    this.#startEpoch += 1;
    this.#streamConnected = false;
    this.#nativeManagedUploads = false;
    this.#pendingStateUpload = null;
    this.#clearReconnectTimer();
    this.#clearStateUploadRetryTimer();
    const handles = this.#handles;
    this.#handles = [];
    await Promise.allSettled(handles.map((handle) => handle.remove()));
    await this.#plugin.disconnectCommandStream().catch(() => undefined);
    this.#reconnectAttempt = 0;
    this.#stateUploadRetryAttempt = 0;
    this.#setStatus("stopped", null);
  }

  async #applyDialerRoleChange(
    role: DialerRoleStatus,
    companion?: CompanionModeStatus | null,
  ): Promise<void> {
    const companionEligible = Boolean(
      companion?.companionModeEnabled || companion?.deviceRole === "outbound_companion",
    );
    if (role.held || companionEligible) {
      if (role.held && this.#lastSyncedSettings) {
        await this.#plugin
          .configureAutoAnswer({
            enabled: this.#lastSyncedSettings.answerRingDelay > 0,
            answerRingDelay: this.#lastSyncedSettings.answerRingDelay,
          })
          .catch((error) => this.#onError?.(error));
      }
      if (!this.#started) {
        await this.start().catch((error) => this.#onError?.(error));
      }
    } else if (this.#started) {
      await this.stop().catch((error) => this.#onError?.(error));
    }
  }

  #handleNativeCallState(rawEvent: unknown): void {
    const parsed = phoneLineCallStateEventSchema.safeParse(rawEvent);
    if (!parsed.success) {
      this.#onError?.(parsed.error);
      return;
    }
    this.#lastCallState = parsed.data;
    this.#emitStatus();
    if (!this.#started || this.#nativeManagedUploads) return;

    // Coalesce queued uploads to the latest authoritative cellular state snapshot.
    this.#pendingStateUpload = parsed.data;
    this.#clearStateUploadRetryTimer();
    if (this.#uploadingState) return;
    void this.#drainStateUploads();
  }

  async #drainStateUploads(): Promise<void> {
    this.#uploadingState = true;
    try {
      while (this.#started && !this.#nativeManagedUploads && this.#pendingStateUpload) {
        const next = this.#pendingStateUpload;
        this.#pendingStateUpload = null;
        try {
          await this.#plugin.postCallStateToDaemon(next);
          this.#stateUploadRetryAttempt = 0;
          if (this.#started && this.#streamConnected && this.#connectionState !== "connected") {
            this.#setStatus("connected", null);
          }
        } catch (error) {
          this.#onError?.(error);
          const reason = sanitizeAckError(error);
          if (this.#started) {
            this.#setStatus("local_failsafe", reason);
            if (!isTerminalStreamError(reason)) {
              // Retain latest unsent snapshot and schedule bounded exponential-backoff retry.
              if (this.#pendingStateUpload === null) {
                this.#pendingStateUpload = next;
              }
              this.#scheduleStateUploadRetry();
            }
          }
          return;
        }
      }
    } finally {
      this.#uploadingState = false;
    }
  }

  #scheduleStateUploadRetry(): void {
    if (!this.#started || this.#nativeManagedUploads || this.#stateUploadRetryTimer !== undefined) {
      return;
    }
    const delayMs = Math.min(
      this.#initialReconnectDelayMs * 2 ** this.#stateUploadRetryAttempt,
      this.#maxReconnectDelayMs,
    );
    this.#stateUploadRetryAttempt += 1;
    this.#stateUploadRetryTimer = setTimeout(() => {
      this.#stateUploadRetryTimer = undefined;
      if (
        this.#started &&
        !this.#nativeManagedUploads &&
        this.#pendingStateUpload &&
        !this.#uploadingState
      ) {
        void this.#drainStateUploads();
      }
    }, delayMs);
  }

  #clearStateUploadRetryTimer(): void {
    if (this.#stateUploadRetryTimer !== undefined) {
      clearTimeout(this.#stateUploadRetryTimer);
      this.#stateUploadRetryTimer = undefined;
    }
  }

  async #handleDaemonCommand(rawCommand: unknown): Promise<void> {
    if (!this.#started) return;
    const parsed = phoneLineCallCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      const rawId =
        typeof rawCommand === "object" &&
        rawCommand !== null &&
        "commandId" in rawCommand &&
        typeof (rawCommand as { commandId?: unknown }).commandId === "string"
          ? (rawCommand as { commandId: string }).commandId.trim()
          : "";
      if (rawId) {
        const errorAck = phoneLineCallCommandAckSchema.safeParse({
          commandId: rawId,
          ok: false,
          error: "Invalid phone-line command payload.",
          timestamp: this.#now().toISOString(),
        });
        if (errorAck.success) {
          await this.#sendAck(errorAck.data);
        }
      }
      return;
    }

    const command = parsed.data;
    if (this.#seenCommands.has(command.commandId)) {
      const cached = this.#seenCommands.get(command.commandId);
      if (cached) await this.#sendAck(cached);
      return;
    }
    this.#recordSeenCommand(command.commandId, null);

    const ack = await this.#executeCommand(command);
    this.#recordSeenCommand(command.commandId, ack);
    await this.#sendAck(ack);
  }

  #recordSeenCommand(commandId: string, ack: PhoneLineCallCommandAck | null): void {
    this.#seenCommands.set(commandId, ack);
    while (this.#seenCommands.size > MAX_SEEN_COMMAND_IDS) {
      const oldest = this.#seenCommands.keys().next().value;
      if (oldest === undefined) break;
      this.#seenCommands.delete(oldest);
    }
  }

  async #executeCommand(command: PhoneLineCallCommand): Promise<PhoneLineCallCommandAck> {
    try {
      let outcome: NativePhoneLineCommandOutcome;
      switch (command.type) {
        case "answer":
          outcome = await this.#plugin.answer(
            command.callId ? { callId: command.callId } : undefined,
          );
          break;
        case "end_call":
          outcome = await this.#plugin.endCall({
            ...(command.callId ? { callId: command.callId } : {}),
            ...(command.reason ? { reason: command.reason } : {}),
          });
          break;
        case "place_call":
          outcome = await this.#plugin.placeCall({ phoneNumber: command.phoneNumber });
          break;
        case "send_dtmf":
          outcome = await this.#plugin.sendDtmf({
            ...(command.callId ? { callId: command.callId } : {}),
            digits: command.digits,
            ...(command.pauseMs !== undefined ? { pauseMs: command.pauseMs } : {}),
            ...(command.sendAs ? { sendAs: command.sendAs } : {}),
          });
          break;
        case "route_audio":
          outcome = await this.#plugin.routeAudioToUsbHeadset({ route: command.route });
          break;
        case "take_over":
          outcome = this.#plugin.takeOverCall
            ? await this.#plugin.takeOverCall({
                ...(command.callId ? { callId: command.callId } : {}),
                ...(command.reason ? { reason: command.reason } : {}),
              })
            : { ok: false, error: "Take over is not supported on this Android build." };
          break;
      }

      const candidate = {
        commandId: command.commandId,
        ok: outcome.ok,
        ...(outcome.error || !outcome.ok ? { error: sanitizeAckError(outcome.error) } : {}),
        ...(command.type === "place_call" && outcome.ok && outcome.callId
          ? { callId: outcome.callId }
          : {}),
        ...(outcome.dtmfDigitsSent ? { dtmfDigitsSent: outcome.dtmfDigitsSent } : {}),
        ...(outcome.dtmfSentAs ? { dtmfSentAs: outcome.dtmfSentAs } : {}),
        timestamp: outcome.timestamp ?? this.#now().toISOString(),
      };
      const validated = phoneLineCallCommandAckSchema.safeParse(candidate);
      if (validated.success) return validated.data;
      return phoneLineCallCommandAckSchema.parse({
        commandId: command.commandId,
        ok: outcome.ok,
        ...(!outcome.ok ? { error: sanitizeAckError(outcome.error) } : {}),
        timestamp: this.#now().toISOString(),
      });
    } catch (error) {
      return phoneLineCallCommandAckSchema.parse({
        commandId: command.commandId,
        ok: false,
        error: sanitizeAckError(error),
        timestamp: this.#now().toISOString(),
      });
    }
  }

  async #sendAck(ack: PhoneLineCallCommandAck): Promise<void> {
    try {
      await this.#plugin.postCommandAckToDaemon(ack);
    } catch (error) {
      this.#onError?.(error);
      if (this.#started) {
        this.#setStatus("local_failsafe", sanitizeAckError(error));
      }
    }
  }

  #handleStreamStatus(event: CommandStreamStatusEvent): void {
    if (!this.#started) return;
    if (event.state === "connected") {
      this.#clearReconnectTimer();
      this.#clearStateUploadRetryTimer();
      this.#reconnectAttempt = 0;
      this.#stateUploadRetryAttempt = 0;
      this.#streamConnected = true;
      this.#setStatus("connected", null);
      if (this.#lastCallState && !this.#nativeManagedUploads) {
        this.#handleNativeCallState(this.#lastCallState);
      }
      return;
    }

    this.#streamConnected = false;
    this.#setStatus(
      "local_failsafe",
      event.reason ?? "Daemon command stream disconnected; local manual controls remain active",
    );
    if (!isTerminalStreamError(event.reason)) {
      this.#scheduleReconnect();
    }
  }

  async #connectStream(): Promise<void> {
    if (!this.#started) return;
    this.#setStatus("connecting", this.#lastError);
    try {
      const result = await this.#plugin.connectCommandStream();
      this.#nativeManagedUploads = result.nativeManaged === true;
    } catch (error) {
      this.#onError?.(error);
      const reason = sanitizeAckError(error);
      this.#streamConnected = false;
      this.#setStatus("local_failsafe", reason);
      if (!isTerminalStreamError(reason)) {
        this.#scheduleReconnect();
      }
    }
  }

  #scheduleReconnect(): void {
    if (!this.#started || this.#reconnectTimer !== undefined) return;
    const delayMs = Math.min(
      this.#initialReconnectDelayMs * 2 ** this.#reconnectAttempt,
      this.#maxReconnectDelayMs,
    );
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connectStream();
    }, delayMs);
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
  }

  #setStatus(state: PhoneLineBridgeConnectionState, lastError: string | null): void {
    this.#connectionState = state;
    this.#lastError = lastError;
    this.#emitStatus();
  }

  #emitStatus(): void {
    try {
      this.#onStatusChange?.(this.status());
    } catch (error) {
      this.#onError?.(error);
    }
  }
}
