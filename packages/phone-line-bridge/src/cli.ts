import { phoneLineControlSnapshotSchema } from "@overseer/protocol";
import {
  createHttpOverseerSignalingClient,
  PhoneLineBridge,
  type ActiveBridgedCall,
  type OverseerCallSignalingClient,
  type WebRtcAudioPeerFactory,
} from "./bridge.ts";
import {
  createSystemMdnsDiscoveryAdapter,
  Ipv4EndpointCache,
  type VocalisDiscoveryAdapter,
} from "./discovery.ts";
import { assertValidBearerToken, assertValidSni, normalizeSpkiSha256 } from "./pinned-tls.ts";
import {
  VOCALIS_SNI,
  type CellularCallStateEvent,
  type VocalisConnectionHealth,
} from "./protocol.ts";

export const DEFAULT_OVERSEER_CONTROL_URL = "http://127.0.0.1:43123" as const;
export const DEFAULT_CALL_STATE_POLL_MS = 250 as const;

export type BridgeCliConfig = {
  deviceId: string;
  pinnedSpkiSha256: string;
  bearerToken: string;
  overseerUrl: string;
  overseerToken?: string;
  ipv4CachePath?: string;
  sni: string;
  callStatePollMs: number;
  webrtcAdapterModule?: string;
};

function parseCliFlag(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag && i + 1 < argv.length) {
      return argv[i + 1]?.trim() || undefined;
    }
    if (arg?.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim() || undefined;
    }
  }
  return undefined;
}

function assertValidOverseerUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`OVERSEER_CONTROL_URL is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`OVERSEER_CONTROL_URL must use http: or https: (got ${parsed.protocol})`);
  }
  return raw.replace(/\/+$/, "");
}

/**
 * Parses standalone worker configuration from environment variables (and optional CLI flags) so
 * the phone-line bridge runs outside `overseerd`'s core event loop without exposing Vocalis
 * secrets in argv.
 */
export function parseBridgeCliEnv(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = [],
): BridgeCliConfig {
  const deviceId = env.SKYPHONE_VOCALIS_DEVICE_ID?.trim() ?? "";
  const pinnedSpkiSha256 = env.SKYPHONE_VOCALIS_SPKI_SHA256?.trim() ?? "";
  const bearerToken = env.SKYPHONE_VOCALIS_BEARER_TOKEN?.trim() ?? "";
  const overseerUrl = assertValidOverseerUrl(
    parseCliFlag(argv, "--overseer-url") ||
      env.OVERSEER_CONTROL_URL?.trim() ||
      DEFAULT_OVERSEER_CONTROL_URL,
  );
  const overseerToken =
    parseCliFlag(argv, "--overseer-token") || env.OVERSEER_CONTROL_TOKEN?.trim() || undefined;
  const ipv4CachePath = env.SKYPHONE_VOCALIS_IPV4_CACHE_PATH?.trim() || undefined;
  const sni = env.SKYPHONE_VOCALIS_SNI?.trim() || VOCALIS_SNI;
  const webrtcAdapterModule =
    parseCliFlag(argv, "--webrtc-adapter") ||
    env.SKYPHONE_WEBRTC_ADAPTER_MODULE?.trim() ||
    undefined;

  const rawPoll = env.SKYPHONE_CALL_STATE_POLL_MS?.trim();
  let callStatePollMs: number = DEFAULT_CALL_STATE_POLL_MS;
  if (rawPoll) {
    const parsedPoll = Number(rawPoll);
    if (!Number.isInteger(parsedPoll) || parsedPoll < 50 || parsedPoll > 10_000) {
      throw new Error("SKYPHONE_CALL_STATE_POLL_MS must be an integer between 50 and 10000");
    }
    callStatePollMs = parsedPoll;
  }

  if (!deviceId) throw new Error("SKYPHONE_VOCALIS_DEVICE_ID is required");
  if (!pinnedSpkiSha256) throw new Error("SKYPHONE_VOCALIS_SPKI_SHA256 is required");
  if (!bearerToken) throw new Error("SKYPHONE_VOCALIS_BEARER_TOKEN is required");
  normalizeSpkiSha256(pinnedSpkiSha256);
  assertValidBearerToken(bearerToken);
  if (overseerToken) assertValidBearerToken(overseerToken);
  assertValidSni(sni);

  return {
    deviceId,
    pinnedSpkiSha256,
    bearerToken,
    overseerUrl,
    ...(overseerToken ? { overseerToken } : {}),
    ...(ipv4CachePath ? { ipv4CachePath } : {}),
    sni,
    callStatePollMs,
    ...(webrtcAdapterModule ? { webrtcAdapterModule } : {}),
  };
}

export type OverseerCallStateSubscriberOptions = {
  overseerUrl: string;
  overseerToken?: string;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  onCallState: (event: CellularCallStateEvent) => void | Promise<void>;
  onError?: (error: Error) => void;
};

export type OverseerCallStateSubscriber = {
  start(): void;
  pollOnce(): Promise<void>;
  stop(): void;
};

/**
 * Polls Overseer's authoritative cellular call-state endpoint (`GET /v1/phone-line/call-state`
 * populated strictly by Android `InCallService` / `TelephonyCallback`) and emits deduplicated
 * state transitions into `PhoneLineBridge.handleCellularCallState`.
 */
export function createOverseerCallStateSubscriber(
  options: OverseerCallStateSubscriberOptions,
): OverseerCallStateSubscriber {
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = options.overseerUrl.replace(/\/+$/, "");
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CALL_STATE_POLL_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;
  let stopped = true;
  let inFlight = false;
  let lastEventKey: string | null = null;
  let lastObservedState: CellularCallStateEvent["state"] = "idle";

  const pollOnce = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    const abort = new AbortController();
    activeAbort = abort;
    try {
      const response = await fetchFn(`${baseUrl}/v1/phone-line/call-state`, {
        method: "GET",
        headers: options.overseerToken
          ? { Authorization: `Bearer ${options.overseerToken}` }
          : undefined,
        signal: abort.signal,
      });
      if (!response.ok) {
        throw new Error(`GET /v1/phone-line/call-state failed (${response.status})`);
      }
      const snapshot = phoneLineControlSnapshotSchema.parse(await response.json());
      const stateEvent = snapshot.callState;
      if (!stateEvent) {
        if (lastObservedState !== "idle" && lastObservedState !== "ended") {
          lastObservedState = "idle";
          lastEventKey = "idle::null";
          await options.onCallState({ state: "idle" });
        }
        return;
      }

      const key = `${stateEvent.state}|${stateEvent.callId ?? ""}|${stateEvent.sequence ?? ""}|${stateEvent.timestamp}`;
      if (key === lastEventKey) return;
      lastEventKey = key;
      lastObservedState = stateEvent.state;

      const normalized: CellularCallStateEvent = {
        state: stateEvent.state,
        ...(stateEvent.callId ? { callId: stateEvent.callId } : {}),
        ...(stateEvent.callerNumber !== undefined ? { callerNumber: stateEvent.callerNumber } : {}),
        ...(stateEvent.direction ? { direction: stateEvent.direction } : {}),
        timestamp: stateEvent.timestamp,
      };
      await options.onCallState(normalized);
    } catch (error) {
      if (stopped && abort.signal.aborted) return;
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (activeAbort === abort) activeAbort = null;
      inFlight = false;
    }
  };

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      void pollOnce().finally(() => {
        if (!stopped) scheduleNext();
      });
    }, pollIntervalMs);
    timer.unref?.();
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      void pollOnce().finally(() => {
        if (!stopped) scheduleNext();
      });
    },
    pollOnce,
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      activeAbort?.abort();
      activeAbort = null;
    },
  };
}

/**
 * Allocates an authenticated Overseer `phone_call` session over `/v1/control` so `POST
 * /v1/openai/calls` has a live owning control socket and epoch, and tears down the control socket
 * when the call ends or the bridge shuts down.
 */
export function createOverseerControlSessionAllocator(options: {
  overseerUrl: string;
  overseerToken?: string;
  timeoutMs?: number;
}): {
  allocate: (
    event: CellularCallStateEvent,
  ) => Promise<{ sessionId: string; connectionEpoch: number }>;
  closeAll: () => void;
} {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const openSockets = new Set<WebSocket>();
  const wsBase = options.overseerUrl
    .replace(/\/+$/, "")
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");

  return {
    async allocate(event: CellularCallStateEvent) {
      const sessionId = `phone-line-${event.callId ?? crypto.randomUUID()}`;
      const ws = new WebSocket(`${wsBase}/v1/control`, {
        headers: {
          ...(options.overseerToken ? { Authorization: `Bearer ${options.overseerToken}` } : {}),
          "x-client-id": "overseer-phone-line-bridge",
        },
      } as never);
      openSockets.add(ws);
      ws.addEventListener("close", () => openSockets.delete(ws));

      return await new Promise<{ sessionId: string; connectionEpoch: number }>(
        (resolve, reject) => {
          let settled = false;
          const finish = (err?: Error, result?: { sessionId: string; connectionEpoch: number }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
              try {
                ws.close();
              } catch {
                // Ignore close errors on failed startup.
              }
              openSockets.delete(ws);
              reject(err);
            } else {
              resolve(result!);
            }
          };

          const timer = setTimeout(() => {
            finish(new Error("Timed out waiting for Overseer control session acknowledgment"));
          }, timeoutMs);
          timer.unref?.();

          ws.addEventListener("error", () => {
            finish(new Error("Overseer control WebSocket failed during phone-call session start"));
          });
          ws.addEventListener("close", () => {
            finish(new Error("Overseer control WebSocket closed before session ack"));
          });
          ws.addEventListener("message", (msg) => {
            try {
              const data = JSON.parse(String(msg.data)) as Record<string, unknown>;
              if (
                data.type === "session" &&
                data.sessionId === sessionId &&
                typeof data.connectionEpoch === "number" &&
                Number.isInteger(data.connectionEpoch)
              ) {
                finish(undefined, { sessionId, connectionEpoch: data.connectionEpoch });
              }
            } catch {
              // Ignore non-JSON control messages.
            }
          });
          ws.addEventListener(
            "open",
            () => {
              ws.send(
                JSON.stringify({
                  type: "start",
                  sessionId,
                  provider: "openai",
                  owner: "desktop",
                  sessionChannel: "phone_call",
                  ...(event.callerNumber !== undefined ? { callerNumber: event.callerNumber } : {}),
                  ...(event.direction ? { callDirection: event.direction } : {}),
                }),
              );
            },
            { once: true },
          );
        },
      );
    },
    closeAll() {
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      openSockets.clear();
    },
  };
}

export type StandalonePhoneLineBridgeOptions = {
  config: BridgeCliConfig;
  peerFactory?: WebRtcAudioPeerFactory;
  discovery?: VocalisDiscoveryAdapter;
  cache?: Ipv4EndpointCache;
  signaling?: OverseerCallSignalingClient;
  allocateSession?: (
    event: CellularCallStateEvent,
  ) =>
    | Promise<{ sessionId: string; connectionEpoch: number }>
    | { sessionId: string; connectionEpoch: number };
  fetchImpl?: typeof fetch;
  onCallStarted?: (call: ActiveBridgedCall) => void;
  onCallEnded?: (call: ActiveBridgedCall, reason: string) => void;
  onHealthChange?: (health: VocalisConnectionHealth) => void;
  onError?: (error: Error) => void;
};

export type StandalonePhoneLineBridge = {
  readonly bridge: PhoneLineBridge;
  readonly subscriber: OverseerCallStateSubscriber;
  start(): Promise<void>;
  stop(): Promise<void>;
};

async function resolvePeerFactory(
  options: StandalonePhoneLineBridgeOptions,
): Promise<WebRtcAudioPeerFactory> {
  if (options.peerFactory) return options.peerFactory;
  if (options.config.webrtcAdapterModule) {
    const mod = (await import(options.config.webrtcAdapterModule)) as {
      createWebRtcAudioPeerFactory?: () => WebRtcAudioPeerFactory | Promise<WebRtcAudioPeerFactory>;
      default?:
        | WebRtcAudioPeerFactory
        | (() => WebRtcAudioPeerFactory | Promise<WebRtcAudioPeerFactory>);
    };
    if (typeof mod.createWebRtcAudioPeerFactory === "function") {
      return await mod.createWebRtcAudioPeerFactory();
    }
    if (typeof mod.default === "function") {
      return await mod.default();
    }
    if (mod.default && typeof mod.default.createPeer === "function") {
      return mod.default;
    }
    throw new Error(
      `WebRTC adapter module "${options.config.webrtcAdapterModule}" must export createWebRtcAudioPeerFactory() or a default WebRtcAudioPeerFactory`,
    );
  }
  throw new Error(
    "A WebRTC audio peer adapter is required to bridge call audio. Supply peerFactory programmatically or set SKYPHONE_WEBRTC_ADAPTER_MODULE / --webrtc-adapter.",
  );
}

/**
 * Constructs the full standalone Overseer phone-line bridge wired to:
 * 1. Vocalis gateway (cached IPv4 + mDNS fallback + TLS 1.3 SNI `vocalis.local` + pinned SPKI)
 * 2. Overseer's authoritative cellular call-state stream (`GET /v1/phone-line/call-state`)
 * 3. Overseer's `POST /v1/openai/calls` signaling (`sessionChannel: "phone_call"`, `recordCalls: false`)
 *
 * Refuses to start without a real `WebRtcAudioPeerFactory` so audio is never silently dropped.
 */
export async function createStandalonePhoneLineBridge(
  options: StandalonePhoneLineBridgeOptions,
): Promise<StandalonePhoneLineBridge> {
  const peerFactory = await resolvePeerFactory(options);
  const { config } = options;

  const sessionAllocator = options.allocateSession
    ? null
    : createOverseerControlSessionAllocator({
        overseerUrl: config.overseerUrl,
        ...(config.overseerToken ? { overseerToken: config.overseerToken } : {}),
      });

  const signaling =
    options.signaling ??
    createHttpOverseerSignalingClient({
      baseUrl: config.overseerUrl,
      ...(config.overseerToken ? { bearerToken: config.overseerToken } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

  const bridge = new PhoneLineBridge({
    vocalis: {
      deviceId: config.deviceId,
      pinnedSpkiSha256: config.pinnedSpkiSha256,
      bearerToken: config.bearerToken,
      sni: config.sni,
      discovery: options.discovery ?? createSystemMdnsDiscoveryAdapter(),
      cache:
        options.cache ??
        new Ipv4EndpointCache(config.ipv4CachePath ? { cacheFilePath: config.ipv4CachePath } : {}),
    },
    signaling,
    peerFactory,
    allocateSession: options.allocateSession ?? ((event) => sessionAllocator!.allocate(event)),
    onCallStarted: options.onCallStarted,
    onCallEnded: (call, reason) => {
      sessionAllocator?.closeAll();
      options.onCallEnded?.(call, reason);
    },
    onHealthChange: options.onHealthChange,
    onError: options.onError,
  });

  const subscriber = createOverseerCallStateSubscriber({
    overseerUrl: config.overseerUrl,
    ...(config.overseerToken ? { overseerToken: config.overseerToken } : {}),
    pollIntervalMs: config.callStatePollMs,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    onCallState: async (event) => {
      await bridge.handleCellularCallState(event);
    },
    onError: options.onError,
  });

  let stopped = false;

  return {
    bridge,
    subscriber,
    async start() {
      stopped = false;
      await bridge.start();
      if (!stopped) {
        subscriber.start();
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      subscriber.stop();
      await bridge.stop();
      sessionAllocator?.closeAll();
    },
  };
}

export type RunPhoneLineBridgeCliOptions = Omit<StandalonePhoneLineBridgeOptions, "config"> & {
  env?: Record<string, string | undefined>;
  argv?: readonly string[];
  signal?: AbortSignal;
  log?: (event: Record<string, unknown>) => void;
  logError?: (event: Record<string, unknown>) => void;
};

/**
 * Testable CLI entry point: parses config, starts Vocalis + Overseer call-state bridge, and
 * shuts down cleanly when `signal` aborts (or on `SIGINT`/`SIGTERM` when invoked as main).
 */
export async function runPhoneLineBridgeCli(
  options: RunPhoneLineBridgeCliOptions = {},
): Promise<StandalonePhoneLineBridge> {
  const config = parseBridgeCliEnv(options.env ?? process.env, options.argv ?? []);
  const log = options.log ?? ((payload) => console.log(JSON.stringify(payload)));
  const logError = options.logError ?? ((payload) => console.error(JSON.stringify(payload)));

  const standalone = await createStandalonePhoneLineBridge({
    ...options,
    config,
    onCallStarted: (call) => {
      log({
        event: "phone_line.call_started",
        callId: call.callId,
        sessionId: call.sessionId,
        callDirection: call.callDirection,
      });
      options.onCallStarted?.(call);
    },
    onCallEnded: (call, reason) => {
      log({
        event: "phone_line.call_ended",
        callId: call.callId,
        sessionId: call.sessionId,
        reason,
        callerFramesForwarded: call.callerFramesForwarded,
        modelFramesForwarded: call.modelFramesForwarded,
      });
      options.onCallEnded?.(call, reason);
    },
    onHealthChange: (health) => {
      if (health.status === "connected" || health.status === "reconnecting") {
        log({
          event: `vocalis.${health.status}`,
          ipv4: health.resolvedIp,
          port: health.port,
          fromCache: health.usingCachedIp,
          usbAudioState: health.usbAudioState,
        });
      }
      options.onHealthChange?.(health);
    },
    onError: (error) => {
      logError({ event: "phone_line.error", message: error.message });
      options.onError?.(error);
    },
  });

  if (options.signal) {
    const onAbort = () => {
      void standalone.stop();
    };
    if (options.signal.aborted) {
      await standalone.stop();
      return standalone;
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  await standalone.start();
  return standalone;
}

if (import.meta.main) {
  const controller = new AbortController();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    controller.abort();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    const standalone = await runPhoneLineBridgeCli({
      env: process.env,
      argv: process.argv.slice(2),
      signal: controller.signal,
    });
    if (controller.signal.aborted) {
      await standalone.stop();
      process.exit(0);
    }
    await new Promise<void>((resolve) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          void standalone.stop().finally(() => resolve());
        },
        { once: true },
      );
    });
    process.exit(0);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "phone_line.fatal",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  }
}
