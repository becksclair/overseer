import crypto from "node:crypto";
import type { TLSSocket } from "node:tls";
import {
  Ipv4EndpointCache,
  resolveVocalisEndpoint,
  type ResolvedVocalisEndpoint,
  type VocalisDiscoveryAdapter,
} from "./discovery.ts";
import {
  assertValidBearerToken,
  assertValidHttpPath,
  assertValidSni,
  connectPinnedTls13,
  SpkiPinMismatchError,
  TlsVersionError,
} from "./pinned-tls.ts";
import {
  parseVocalisServerMessage,
  VOCALIS_DEFAULT_MAX_MESSAGE_BYTES,
  VOCALIS_FRAME_BYTES,
  VOCALIS_GATEWAY_PATH,
  VOCALIS_HARD_MAX_MESSAGE_BYTES,
  VOCALIS_SNI,
  type VocalisAudioControl,
  type VocalisConnectionHealth,
  type VocalisHelloMessage,
  type VocalisUsbAudioState,
} from "./protocol.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const MAX_FRAGMENT_CHUNKS = 64;
const MAX_CLOSE_REASON_BYTES = 123;

export class VocalisGatewayHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(status: number, statusText: string, retryAfterMs?: number) {
    super(`Vocalis gateway HTTP ${status} ${statusText}`.trim());
    this.name = "VocalisGatewayHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function encodeMaskedClientFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;

  const maskKey = crypto.randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  maskKey.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i += 1) {
    frame[offset + i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
  }
  return frame;
}

function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.byteLength <= maxBytes) return encoded;
  let end = maxBytes;
  // Avoid cutting inside a multi-byte UTF-8 continuation sequence.
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return encoded.subarray(0, end);
}

function parseRetryAfterMs(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), 120_000);
  }
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, Math.min(timestamp - Date.now(), 120_000));
  }
  return undefined;
}

type PinnedWsCallbacks = {
  onText: (text: string) => void;
  onBinary: (data: Uint8Array) => void;
  onClose: (code: number, reason: string) => void;
  onError: (error: Error) => void;
};

/**
 * Low-level RFC 6455 WebSocket session running over a SPKI-pinned TLS 1.3 socket.
 */
class PinnedWebSocketSession {
  private readonly socket: TLSSocket;
  private readonly callbacks: PinnedWsCallbacks;
  private maxMessageBytes: number;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;
  private closed = false;

  constructor(
    socket: TLSSocket,
    initialBytes: Buffer,
    maxMessageBytes: number,
    callbacks: PinnedWsCallbacks,
  ) {
    this.socket = socket;
    this.maxMessageBytes = Math.min(
      Math.max(maxMessageBytes, 1024),
      VOCALIS_HARD_MAX_MESSAGE_BYTES,
    );
    this.callbacks = callbacks;

    this.socket.on("data", (chunk: Buffer) => this.handleData(chunk));
    this.socket.once("error", (error) => {
      if (!this.closed) {
        this.closed = true;
        this.rxBuffer = Buffer.alloc(0);
        this.fragChunks = [];
        this.callbacks.onError(error);
      }
    });
    this.socket.once("close", () => {
      if (!this.closed) {
        this.closed = true;
        this.rxBuffer = Buffer.alloc(0);
        this.fragChunks = [];
        this.callbacks.onClose(1006, "socket closed");
      }
    });

    if (initialBytes.length > 0) {
      queueMicrotask(() => {
        if (!this.closed) this.handleData(initialBytes);
      });
    }
  }

  setMaxMessageBytes(limit: number): void {
    if (Number.isInteger(limit) && limit >= 1024 && limit <= VOCALIS_HARD_MAX_MESSAGE_BYTES) {
      this.maxMessageBytes = limit;
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  sendBinary(payload: Uint8Array): boolean {
    if (!this.isOpen) return false;
    if (payload.byteLength > this.maxMessageBytes) {
      throw new Error(
        `Refusing to send binary frame of ${payload.byteLength} bytes (limit ${this.maxMessageBytes})`,
      );
    }
    this.socket.write(encodeMaskedClientFrame(OPCODE_BINARY, payload));
    return true;
  }

  sendPong(payload: Uint8Array): void {
    if (!this.isOpen) return;
    if (payload.byteLength > 125) return;
    this.socket.write(encodeMaskedClientFrame(OPCODE_PONG, payload));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.rxBuffer = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        const reasonBytes = truncateUtf8Bytes(reason, MAX_CLOSE_REASON_BYTES);
        const payload = Buffer.allocUnsafe(2 + reasonBytes.length);
        payload.writeUInt16BE(code, 0);
        reasonBytes.copy(payload, 2);
        this.socket.write(encodeMaskedClientFrame(OPCODE_CLOSE, payload));
      }
    } catch {
      // Socket already closed.
    }
    this.socket.destroy();
    this.callbacks.onClose(code, reason);
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) return;
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);

    while (!this.closed && this.rxBuffer.length >= 2) {
      const b0 = this.rxBuffer[0]!;
      const b1 = this.rxBuffer[1]!;
      // RFC 6455 §5.2: RSV1-3 MUST be 0 when no extensions are negotiated.
      if ((b0 & 0x70) !== 0) {
        this.close(1002, "unexpected reserved bits");
        return;
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      // RFC 6455 §5.1: server-to-client frames MUST NOT be masked.
      if (masked) {
        this.close(1002, "unexpected masked server frame");
        return;
      }
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuffer.length < offset + 2) return;
        payloadLen = this.rxBuffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.rxBuffer.length < offset + 8) return;
        const bigLen = this.rxBuffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(this.maxMessageBytes)) {
          this.close(1009, "message too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > this.maxMessageBytes) {
        this.close(1009, "message too large");
        return;
      }

      // RFC 6455 §5.5: control frames MUST NOT be fragmented and MUST have payload <= 125 bytes.
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        this.close(1002, "invalid control frame");
        return;
      }

      if (this.rxBuffer.length < offset + payloadLen) return;

      const payload = Buffer.from(this.rxBuffer.subarray(offset, offset + payloadLen));
      this.rxBuffer = this.rxBuffer.subarray(offset + payloadLen);

      this.dispatchFrame(fin, opcode, payload);
    }
  }

  private dispatchFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_PING) {
      this.sendPong(payload);
      return;
    }
    if (opcode === OPCODE_PONG) {
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      if (payload.length === 1) {
        this.close(1002, "invalid close frame length");
        return;
      }
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.close(code, reason);
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (fin && this.fragOpcode === null) {
        this.emitCompleteMessage(opcode, payload);
        return;
      }
      if (this.fragOpcode !== null) {
        this.close(1002, "unexpected interleaved data frame");
        return;
      }
      this.fragOpcode = opcode;
      this.fragChunks = [payload];
      this.fragBytes = payload.length;
      if (fin) {
        this.flushFragmented();
      }
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (this.fragOpcode === null) {
        this.close(1002, "unexpected continuation frame");
        return;
      }
      if (this.fragChunks.length >= MAX_FRAGMENT_CHUNKS) {
        this.close(1009, "too many fragmented frames");
        return;
      }
      this.fragBytes += payload.length;
      if (this.fragBytes > this.maxMessageBytes) {
        this.close(1009, "fragmented message too large");
        return;
      }
      this.fragChunks.push(payload);
      if (fin) {
        this.flushFragmented();
      }
      return;
    }

    this.close(1002, "unknown websocket opcode");
  }

  private flushFragmented(): void {
    const opcode = this.fragOpcode;
    const full = Buffer.concat(this.fragChunks);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;
    if (opcode !== null) {
      this.emitCompleteMessage(opcode, full);
    }
  }

  private emitCompleteMessage(opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_TEXT) {
      this.callbacks.onText(payload.toString("utf8"));
    } else if (opcode === OPCODE_BINARY) {
      this.callbacks.onBinary(
        new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
      );
    }
  }
}

async function performPinnedWebSocketUpgrade(options: {
  endpoint: ResolvedVocalisEndpoint;
  pinnedSpkiSha256: string;
  bearerToken: string;
  sni: string;
  gatewayPath: string;
  connectTimeoutMs: number;
  maxMessageBytes: number;
  signal?: AbortSignal;
  callbacks: PinnedWsCallbacks;
}): Promise<PinnedWebSocketSession> {
  const sni = assertValidSni(options.sni);
  const gatewayPath = assertValidHttpPath(options.gatewayPath);
  const bearerToken = assertValidBearerToken(options.bearerToken);

  // CRITICAL: connectPinnedTls13 verifies TLS 1.3 + leaf SPKI SHA-256 BEFORE resolving.
  // On mismatch it destroys the socket so ZERO HTTP/Bearer bytes are ever written!
  const socket = await connectPinnedTls13({
    host: options.endpoint.ipv4,
    port: options.endpoint.port,
    pinnedSpkiSha256: options.pinnedSpkiSha256,
    sni,
    connectTimeoutMs: options.connectTimeoutMs,
    signal: options.signal,
  });

  const wsKey = crypto.randomBytes(16).toString("base64");
  const expectedAccept = crypto.createHash("sha1").update(`${wsKey}${WS_GUID}`).digest("base64");

  return new Promise((resolve, reject) => {
    let settled = false;
    let headBuf: Buffer = Buffer.alloc(0);

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    const onAbort = () => fail(new Error("WebSocket upgrade aborted"));
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error("Vocalis WebSocket upgrade timed out"));
    }, options.connectTimeoutMs);
    timer.unref?.();

    const onError = (error: Error) => fail(error);
    const onClose = () => fail(new Error("Socket closed during Vocalis WebSocket upgrade"));

    const onData = (chunk: Buffer) => {
      headBuf = headBuf.length === 0 ? chunk : Buffer.concat([headBuf, chunk]);
      const splitIdx = headBuf.indexOf("\r\n\r\n");
      if (splitIdx === -1) {
        if (headBuf.length > 16_384) {
          fail(new Error("Vocalis WebSocket upgrade response headers too large"));
        }
        return;
      }
      if (splitIdx > 16_384) {
        fail(new Error("Vocalis WebSocket upgrade response headers too large"));
        return;
      }

      const headerBlock = headBuf.subarray(0, splitIdx).toString("utf8");
      const leftover = headBuf.subarray(splitIdx + 4);
      const lines = headerBlock.split("\r\n");
      const statusMatch = /^HTTP\/1\.1\s+(\d{3})(?:\s+(.*))?$/.exec(lines[0] ?? "");
      if (!statusMatch?.[1]) {
        fail(new Error(`Malformed WebSocket upgrade status: ${lines[0] ?? ""}`));
        return;
      }
      const status = Number(statusMatch[1]);
      const statusText = statusMatch[2] ?? "";
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }

      if (status !== 101) {
        fail(
          new VocalisGatewayHttpError(
            status,
            statusText,
            parseRetryAfterMs(headers["retry-after"]),
          ),
        );
        return;
      }

      if (headers["sec-websocket-accept"] !== expectedAccept) {
        fail(new Error("Vocalis WebSocket upgrade returned invalid Sec-WebSocket-Accept"));
        return;
      }

      settled = true;
      cleanup();
      resolve(
        new PinnedWebSocketSession(socket, leftover, options.maxMessageBytes, options.callbacks),
      );
    };

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);

    // Omit Origin header per gateway-protocol.md native client rules.
    const requestLines = [
      `GET ${gatewayPath} HTTP/1.1`,
      `Host: ${sni}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Authorization: Bearer ${bearerToken}`,
      `Sec-WebSocket-Key: ${wsKey}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ];
    socket.write(Buffer.from(requestLines.join("\r\n"), "utf8"));
  });
}

export type VocalisGatewayClientListeners = {
  onHello?: (
    hello: VocalisHelloMessage,
    info: { reconnected: boolean; endpoint: ResolvedVocalisEndpoint },
  ) => void;
  onUsbAudioState?: (state: VocalisUsbAudioState) => void;
  onAudioControl?: (control: VocalisAudioControl) => void;
  onCaptureFrame?: (pcm16Le48kFrame: Uint8Array) => void;
  onDisconnect?: (detail: { code: number; reason: string; willReconnect: boolean }) => void;
  onHealthChange?: (health: VocalisConnectionHealth) => void;
  onError?: (error: Error) => void;
};

export type VocalisGatewayClientOptions = {
  deviceId: string;
  pinnedSpkiSha256: string;
  bearerToken: string;
  discovery: VocalisDiscoveryAdapter;
  cache?: Ipv4EndpointCache;
  sni?: string;
  gatewayPath?: string;
  connectTimeoutMs?: number;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  listeners?: VocalisGatewayClientListeners;
};

/**
 * Resilient WSS client for Vocalis (`wss://vocalis.local:8060/gateway`):
 * - Uses cached IPv4 fast path with TTL, falling back to mDNS discovery on socket failure
 * - Persists discovered IPv4 to cache ONLY AFTER TLS 1.3 + leaf SPKI SHA-256 verification succeeds
 * - Enforces TLS 1.3 + SNI `vocalis.local` + leaf SPKI SHA-256 pinning (fail-closed, zero bytes on mismatch)
 * - Consumes `hello` snapshots on connect & mid-call reconnect and honors `frame_bytes` / `max_message_bytes`
 */
export class VocalisGatewayClient {
  private readonly deviceId: string;
  private readonly pinnedSpkiSha256: string;
  private readonly bearerToken: string;
  private readonly discovery: VocalisDiscoveryAdapter;
  private readonly cache: Ipv4EndpointCache;
  private readonly sni: string;
  private readonly gatewayPath: string;
  private readonly connectTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly listeners: VocalisGatewayClientListeners;

  private session: PinnedWebSocketSession | null = null;
  private helloReceived = false;
  private hasConnectedOnce = false;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connectAbort: AbortController | null = null;

  private frameBytes: number = VOCALIS_FRAME_BYTES;
  private maxMessageBytes: number = VOCALIS_DEFAULT_MAX_MESSAGE_BYTES;
  private healthState: VocalisConnectionHealth = {
    status: "disconnected",
    resolvedIp: null,
    port: null,
    usingCachedIp: false,
    usbAudioState: "idle",
    lastHelloAt: null,
    reconnectCount: 0,
    captureFramesReceived: 0,
    playbackFramesSent: 0,
    audioControl: null,
    lastError: null,
  };

  constructor(options: VocalisGatewayClientOptions) {
    this.deviceId = options.deviceId;
    this.pinnedSpkiSha256 = options.pinnedSpkiSha256;
    this.bearerToken = options.bearerToken;
    this.discovery = options.discovery;
    this.cache = options.cache ?? new Ipv4EndpointCache();
    this.sni = options.sni ?? VOCALIS_SNI;
    this.gatewayPath = options.gatewayPath ?? VOCALIS_GATEWAY_PATH;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 250;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 10_000;
    this.listeners = options.listeners ?? {};
  }

  get health(): VocalisConnectionHealth {
    return { ...this.healthState };
  }

  get expectedFrameBytes(): number {
    return this.frameBytes;
  }

  get isConnected(): boolean {
    return this.session?.isOpen === true && this.helloReceived;
  }

  async connect(): Promise<VocalisHelloMessage> {
    this.stopped = false;
    return await this.connectOnce(false);
  }

  sendPlaybackFrame(pcm16Le48kFrame: Uint8Array): boolean {
    if (!this.isConnected || !this.session) return false;
    if (pcm16Le48kFrame.byteLength !== this.frameBytes) {
      throw new Error(
        `Vocalis playback frame must be ${this.frameBytes} bytes (got ${pcm16Le48kFrame.byteLength})`,
      );
    }
    const ok = this.session.sendBinary(pcm16Le48kFrame);
    if (ok) {
      this.healthState.playbackFramesSent += 1;
    }
    return ok;
  }

  close(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectAbort?.abort();
    this.connectAbort = null;
    const current = this.session;
    this.session = null;
    this.helloReceived = false;
    current?.close(1000, "client shutdown");
    this.updateHealth({
      status: "disconnected",
      usbAudioState: "idle",
    });
  }

  private updateHealth(patch: Partial<VocalisConnectionHealth>): void {
    this.healthState = { ...this.healthState, ...patch };
    try {
      this.listeners.onHealthChange?.(this.health);
    } catch {
      // Listener errors must never crash audio transport.
    }
  }

  private async connectOnce(isReconnect: boolean): Promise<VocalisHelloMessage> {
    this.connectAbort?.abort();
    const abort = new AbortController();
    this.connectAbort = abort;

    this.updateHealth({
      status: isReconnect ? "reconnecting" : "connecting",
      lastError: null,
    });

    const endpoint = await resolveVocalisEndpoint({
      deviceId: this.deviceId,
      cache: this.cache,
      discovery: this.discovery,
      cacheUnverified: false,
      signal: abort.signal,
    });

    const reportFailure = (ep: ResolvedVocalisEndpoint, error: unknown): Error => {
      const err = error instanceof Error ? error : new Error(String(error));
      this.updateHealth({
        status: "error",
        resolvedIp: ep.ipv4,
        port: ep.port,
        usingCachedIp: ep.fromCache,
        lastError: err.message,
      });
      if (err instanceof SpkiPinMismatchError || err instanceof TlsVersionError) {
        this.listeners.onError?.(err);
      }
      return err;
    };

    try {
      return await this.openWithEndpoint(endpoint, isReconnect, abort.signal);
    } catch (error) {
      // Security failures (SPKI mismatch or TLS version downgrade) ALWAYS fail closed immediately!
      // If it came from a stale cached IP (e.g. DHCP reassignment), invalidate the cache entry
      // before failing closed so a future restart does not remain stuck on the reassigned host.
      if (error instanceof SpkiPinMismatchError || error instanceof TlsVersionError) {
        if (endpoint.fromCache) {
          this.cache.invalidate(this.deviceId);
        }
        throw reportFailure(endpoint, error);
      }

      // Fast fallback: if the cached IPv4 failed with a socket/transport error, invalidate cache
      // and immediately re-resolve via mDNS discovery once.
      if (
        endpoint.fromCache &&
        !(error instanceof VocalisGatewayHttpError && error.status === 401)
      ) {
        this.cache.invalidate(this.deviceId);
        const freshEndpoint = await resolveVocalisEndpoint({
          deviceId: this.deviceId,
          cache: this.cache,
          discovery: this.discovery,
          forceFresh: true,
          cacheUnverified: false,
          signal: abort.signal,
        });
        try {
          return await this.openWithEndpoint(freshEndpoint, isReconnect, abort.signal);
        } catch (fallbackError) {
          throw reportFailure(freshEndpoint, fallbackError);
        }
      }

      throw reportFailure(endpoint, error);
    }
  }

  private async openWithEndpoint(
    endpoint: ResolvedVocalisEndpoint,
    isReconnect: boolean,
    signal: AbortSignal,
  ): Promise<VocalisHelloMessage> {
    this.helloReceived = false;

    let resolveHello!: (hello: VocalisHelloMessage) => void;
    let rejectHello!: (error: Error) => void;
    let helloSettled = false;
    const helloPromise = new Promise<VocalisHelloMessage>((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });

    const helloTimer = setTimeout(() => {
      if (!helloSettled) {
        helloSettled = true;
        wsSession?.close(1002, "hello timeout");
        rejectHello(new Error("Timed out waiting for Vocalis hello snapshot"));
      }
    }, this.connectTimeoutMs);
    helloTimer.unref?.();

    let wsSession: PinnedWebSocketSession | null = null;
    wsSession = await performPinnedWebSocketUpgrade({
      endpoint,
      pinnedSpkiSha256: this.pinnedSpkiSha256,
      bearerToken: this.bearerToken,
      sni: this.sni,
      gatewayPath: this.gatewayPath,
      connectTimeoutMs: this.connectTimeoutMs,
      maxMessageBytes: this.maxMessageBytes,
      signal,
      callbacks: {
        onText: (rawText) => {
          try {
            const msg = parseVocalisServerMessage(rawText);
            if (!this.helloReceived) {
              if (msg.type !== "hello") {
                throw new Error(`Expected initial Vocalis hello message, got "${msg.type}"`);
              }
              const hello = msg as VocalisHelloMessage;
              const negotiatedMax = hello.max_message_bytes ?? this.maxMessageBytes;
              const computedFrameBytes =
                hello.frame_bytes ??
                Math.round(((hello.rate * hello.frame_ms) / 1000) * hello.channels * 2);
              if (
                computedFrameBytes <= 0 ||
                computedFrameBytes % 2 !== 0 ||
                computedFrameBytes > negotiatedMax
              ) {
                throw new Error(`Invalid Vocalis frame_bytes (${computedFrameBytes})`);
              }
              this.frameBytes = computedFrameBytes;
              if (hello.max_message_bytes) {
                this.maxMessageBytes = hello.max_message_bytes;
                wsSession?.setMaxMessageBytes(hello.max_message_bytes);
              }
              // Persist discovered IPv4 to cache ONLY after TLS 1.3 + SPKI + hello verification!
              if (!endpoint.fromCache) {
                this.cache.set(endpoint);
              }
              this.helloReceived = true;
              const wasReconnect = this.hasConnectedOnce || isReconnect;
              this.hasConnectedOnce = true;
              this.reconnectAttempt = 0;
              this.updateHealth({
                status: "connected",
                resolvedIp: endpoint.ipv4,
                port: endpoint.port,
                usingCachedIp: endpoint.fromCache,
                usbAudioState: hello.state,
                lastHelloAt: new Date().toISOString(),
                reconnectCount: wasReconnect
                  ? this.healthState.reconnectCount + 1
                  : this.healthState.reconnectCount,
                audioControl: hello.audio_control ?? this.healthState.audioControl,
                lastError: null,
              });
              this.listeners.onHello?.(hello, { reconnected: wasReconnect, endpoint });
              clearTimeout(helloTimer);
              if (!helloSettled) {
                helloSettled = true;
                resolveHello(hello);
              }
              return;
            }

            if (msg.type === "state") {
              const state = (msg as { state: VocalisUsbAudioState }).state;
              this.updateHealth({ usbAudioState: state });
              this.listeners.onUsbAudioState?.(state);
            } else if (msg.type === "audio_control") {
              const ac =
                ((msg as { audio_control?: VocalisAudioControl }).audio_control ??
                  (msg as VocalisAudioControl)) ||
                null;
              this.updateHealth({ audioControl: ac });
              if (ac) this.listeners.onAudioControl?.(ac);
            }
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            if (!helloSettled) {
              helloSettled = true;
              clearTimeout(helloTimer);
              wsSession?.close(1002, "invalid hello");
              rejectHello(err);
            }
            this.listeners.onError?.(err);
          }
        },
        onBinary: (data) => {
          if (!this.helloReceived) return;
          if (data.byteLength !== this.frameBytes) return;
          this.healthState.captureFramesReceived += 1;
          this.listeners.onCaptureFrame?.(data);
        },
        onError: (error) => {
          const wasEstablished = this.helloReceived;
          if (!helloSettled) {
            helloSettled = true;
            clearTimeout(helloTimer);
            rejectHello(error);
          }
          this.listeners.onError?.(error);
          if (wasEstablished) {
            this.handleSocketDrop(1006, error.message);
          }
        },
        onClose: (code, reason) => {
          const wasEstablished = this.helloReceived;
          if (!helloSettled) {
            helloSettled = true;
            clearTimeout(helloTimer);
            rejectHello(new Error(`Vocalis socket closed before hello (${code} ${reason})`));
          }
          if (wasEstablished) {
            this.handleSocketDrop(code, reason);
          }
        },
      },
    });

    if (this.stopped || signal.aborted) {
      clearTimeout(helloTimer);
      wsSession.close(1000, "aborted");
      throw new Error("Vocalis gateway connection aborted");
    }

    this.session = wsSession;
    return await helloPromise;
  }

  private handleSocketDrop(code: number, reason: string): void {
    if (this.session === null && this.stopped) return;
    this.session = null;
    this.helloReceived = false;
    const willReconnect = !this.stopped && this.autoReconnect;
    this.updateHealth({
      status: willReconnect ? "reconnecting" : "disconnected",
      usbAudioState: "idle",
      ...(reason ? { lastError: reason } : {}),
    });
    this.listeners.onDisconnect?.({ code, reason, willReconnect });
    if (willReconnect) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(overrideDelayMs?: number): void {
    if (this.stopped || this.reconnectTimer) return;
    const backoff = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, Math.min(this.reconnectAttempt, 6)),
    );
    const delayMs = overrideDelayMs ?? backoff;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.connectOnce(true).catch((error: unknown) => {
        if (this.stopped) return;
        // Never spin-retry on SPKI mismatch, TLS version downgrade, or 401 unauthorized!
        if (
          error instanceof SpkiPinMismatchError ||
          error instanceof TlsVersionError ||
          (error instanceof VocalisGatewayHttpError && error.status === 401)
        ) {
          this.stopped = true;
          this.listeners.onError?.(error);
          return;
        }
        const retryAfterMs =
          error instanceof VocalisGatewayHttpError ? error.retryAfterMs : undefined;
        this.scheduleReconnect(retryAfterMs);
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
}
