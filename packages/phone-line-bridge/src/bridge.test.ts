import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls, { type TLSSocket } from "node:tls";
import {
  createHttpOverseerSignalingClient,
  PhoneLineBridge,
  type ActiveBridgedCall,
  type OverseerCallCreateRequest,
  type OverseerCallEndRequest,
  type OverseerCallSignalingClient,
  type WebRtcAudioPeer,
  type WebRtcAudioPeerFactory,
} from "./bridge.ts";
import { Ipv4EndpointCache, type VocalisDiscoveryAdapter } from "./discovery.ts";
import { computeSpkiSha256FromCertDer, normalizeSpkiSha256 } from "./pinned-tls.ts";
import { parseBridgeCliEnv } from "./cli.ts";
import {
  parseVocalisServerMessage,
  type CellularCallStateEvent,
  type VocalisConnectionHealth,
} from "./protocol.ts";
import { GIVE_UP_MS, arrival, until } from "@overseer/test-support";

const DEVICE_ID = "px8a1-test-device";
const BEARER_TOKEN = "test-bearer-token";
const ANSWER_SDP = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
const FRAME_BYTES = 1920;
const HELLO = {
  type: "hello",
  format: "pcm16le",
  rate: 48_000,
  channels: 1,
  frame_ms: 20,
  state: "idle",
  frame_bytes: FRAME_BYTES,
} as const;

const SIGNALING_SESSION = { sessionId: "overseer-session-1", connectionEpoch: 7 } as const;

let certDir = "";
let certPem = "";
let keyPem = "";
let pinnedSpkiHex = "";

beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), "vocalis-gateway-test-"));
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  const made = Bun.spawnSync([
    ..."openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1".split(
      " ",
    ),
    "-subj",
    "/CN=vocalis.local",
    "-addext",
    "subjectAltName=DNS:vocalis.local",
    "-keyout",
    keyPath,
    "-out",
    certPath,
  ]);
  if (!made.success) {
    throw new Error(`openssl could not mint the Vocalis fixture certificate: ${made.stderr}`);
  }
  certPem = readFileSync(certPath, "utf8");
  keyPem = readFileSync(keyPath, "utf8");
  pinnedSpkiHex = computeSpkiSha256FromCertDer(readFileSync(certPath)).toString("hex");
});

afterAll(() => {
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

async function flush(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Encodes an unmasked (server -> client) RFC 6455 frame. */
function encodeServerFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, Buffer.from(payload)]);
}

type GatewayConnection = {
  socket: TLSSocket;
  upgradeRequest: string;
  textFrames: string[];
  binaryFrames: Uint8Array[];
  closeCodes: number[];
  closed: boolean;
};

/**
 * Minimal TLS 1.3 + RFC 6455 Vocalis gateway fixture used to drive the real bridge end to end.
 * It serves an ephemeral self-signed ECDSA P-256 certificate; the bridge trusts it only through
 * SPKI SHA-256 pinning, exactly like the production device.
 */
class FakeVocalisGateway {
  readonly connections: GatewayConnection[] = [];
  private server: tls.Server | null = null;
  private port = 0;

  constructor(private readonly hello: Record<string, unknown> = HELLO) {}

  get listenPort(): number {
    return this.port;
  }

  get pin(): string {
    return pinnedSpkiHex;
  }

  get connection(): GatewayConnection {
    const connection = this.connections.at(-1);
    if (!connection) throw new Error("FakeVocalisGateway has no connection yet");
    return connection;
  }

  async start(): Promise<void> {
    const server = tls.createServer(
      { cert: certPem, key: keyPem, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" },
      (socket) => this.handleConnection(socket),
    );
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        this.port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async waitForConnection(): Promise<GatewayConnection> {
    await until(() => this.connections.length > 0, "Vocalis gateway connection");
    return this.connection;
  }

  sendText(message: Record<string, unknown> | string): void {
    const text = typeof message === "string" ? message : JSON.stringify(message);
    this.connection.socket.write(encodeServerFrame(0x1, Buffer.from(text, "utf8")));
  }

  sendBinary(bytes: Uint8Array): void {
    this.connection.socket.write(encodeServerFrame(0x2, bytes));
  }

  async stop(): Promise<void> {
    for (const connection of this.connections) connection.socket.destroy();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handleConnection(socket: TLSSocket): void {
    const connection: GatewayConnection = {
      socket,
      upgradeRequest: "",
      textFrames: [],
      binaryFrames: [],
      closeCodes: [],
      closed: false,
    };
    this.connections.push(connection);

    let rx: Buffer = Buffer.alloc(0);
    let upgraded = false;

    socket.on("error", () => {
      connection.closed = true;
    });
    socket.on("close", () => {
      connection.closed = true;
    });
    socket.on("data", (chunk: Buffer) => {
      rx = rx.length === 0 ? chunk : Buffer.concat([rx, chunk]);

      if (!upgraded) {
        const headerEnd = rx.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const head = rx.subarray(0, headerEnd).toString("utf8");
        rx = rx.subarray(headerEnd + 4);
        const wsKey = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1];
        if (!wsKey) {
          socket.destroy();
          return;
        }
        connection.upgradeRequest = head;
        upgraded = true;
        const accept = crypto
          .createHash("sha1")
          .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
        );
        this.sendHello(connection);
      }

      while (rx.length >= 2) {
        const b0 = rx[0]!;
        const b1 = rx[1]!;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rx.length < offset + 2) return;
          payloadLen = rx.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (rx.length < offset + 8) return;
          payloadLen = Number(rx.readBigUInt64BE(offset));
          offset += 8;
        }
        const maskLen = masked ? 4 : 0;
        if (rx.length < offset + maskLen + payloadLen) return;

        const payload = Buffer.from(rx.subarray(offset + maskLen, offset + maskLen + payloadLen));
        if (masked) {
          const maskKey = rx.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
          }
        }
        rx = rx.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x1) {
          connection.textFrames.push(payload.toString("utf8"));
        } else if (opcode === 0x2) {
          connection.binaryFrames.push(new Uint8Array(payload));
        } else if (opcode === 0x8) {
          connection.closeCodes.push(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
        }
      }
    });
  }

  private sendHello(connection: GatewayConnection): void {
    connection.socket.write(
      encodeServerFrame(0x1, Buffer.from(JSON.stringify(this.hello), "utf8")),
    );
  }
}

class FakeSignalingClient implements OverseerCallSignalingClient {
  readonly createCalls: OverseerCallCreateRequest[] = [];
  readonly endCalls: OverseerCallEndRequest[] = [];
  readonly health: VocalisConnectionHealth[] = [];
  createCallError: Error | null = null;

  createCall(request: OverseerCallCreateRequest): Promise<{ answerSdp: string }> {
    this.createCalls.push({ ...request });
    if (this.createCallError) return Promise.reject(this.createCallError);
    return Promise.resolve({ answerSdp: ANSWER_SDP });
  }

  endCall(request: OverseerCallEndRequest): Promise<{ closed: boolean }> {
    this.endCalls.push({ ...request });
    return Promise.resolve({ closed: true });
  }

  reportBridgeHealth(health: VocalisConnectionHealth): void {
    this.health.push({ ...health });
  }
}

class FakePeer implements WebRtcAudioPeer {
  readonly sampleRate = 48_000;
  readonly callerAudio: Uint8Array[] = [];
  readonly answers: string[] = [];
  offers = 0;
  closed = false;
  private readonly modelAudioListeners = new Set<(bytes: Uint8Array) => void>();

  createOffer(): Promise<string> {
    this.offers += 1;
    return Promise.resolve("v=0\r\no=- 42 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n");
  }

  applyAnswer(answerSdp: string): Promise<void> {
    this.answers.push(answerSdp);
    return Promise.resolve();
  }

  pushCallerAudio(pcm16LeBytes: Uint8Array): void {
    this.callerAudio.push(new Uint8Array(pcm16LeBytes));
  }

  onModelAudio(listener: (pcm16LeBytes: Uint8Array) => void): () => void {
    this.modelAudioListeners.add(listener);
    return () => {
      this.modelAudioListeners.delete(listener);
    };
  }

  get modelAudioListenerCount(): number {
    return this.modelAudioListeners.size;
  }

  emitModelAudio(pcm16LeBytes: Uint8Array): void {
    // Snapshot listeners so a listener unsubscribing mid-emit cannot skip a peer callback.
    const listeners = Array.from(this.modelAudioListeners);
    for (const listener of listeners) listener(pcm16LeBytes);
  }

  close(): void {
    this.closed = true;
  }
}

type BridgeFixture = {
  gateway: FakeVocalisGateway;
  signaling: FakeSignalingClient;
  peers: FakePeer[];
  peerFactory: WebRtcAudioPeerFactory;
  started: ActiveBridgedCall[];
  ended: { call: ActiveBridgedCall; reason: string }[];
  errors: Error[];
  bridge: PhoneLineBridge;
  discoveryCalls: string[];
  stop: () => Promise<void>;
};

const activeFixtures: BridgeFixture[] = [];

async function startBridge(
  options: {
    hello?: Record<string, unknown>;
    peerSampleRate?: number;
    signaling?: OverseerCallSignalingClient;
    peerFactory?: WebRtcAudioPeerFactory;
    allocateSession?: () => {
      sessionId: string;
      connectionEpoch: number;
      outputGainDb?: number;
      release?: () => void;
    };
  } = {},
): Promise<BridgeFixture> {
  const gateway = new FakeVocalisGateway(options.hello);
  await gateway.start();

  const signaling = new FakeSignalingClient();
  const peers: FakePeer[] = [];
  const started: ActiveBridgedCall[] = [];
  const ended: { call: ActiveBridgedCall; reason: string }[] = [];
  const errors: Error[] = [];
  const discoveryCalls: string[] = [];

  const discovery: VocalisDiscoveryAdapter = {
    discover(deviceId) {
      discoveryCalls.push(deviceId);
      return Promise.resolve({
        deviceId,
        ipv4: "127.0.0.1",
        port: gateway.listenPort,
        host: "vocalis.local",
      });
    },
  };

  const peerFactory: WebRtcAudioPeerFactory = options.peerFactory ?? {
    createPeer() {
      const peer = new FakePeer();
      peers.push(peer);
      return peer;
    },
  };

  const bridge = new PhoneLineBridge({
    vocalis: {
      deviceId: DEVICE_ID,
      pinnedSpkiSha256: gateway.pin,
      bearerToken: BEARER_TOKEN,
      discovery,
      cache: new Ipv4EndpointCache(),
      connectTimeoutMs: GIVE_UP_MS,
      autoReconnect: false,
    },
    signaling: options.signaling ?? signaling,
    peerFactory,
    allocateSession: options.allocateSession ?? (() => ({ ...SIGNALING_SESSION })),
    onCallStarted: (call) => started.push(call),
    onCallEnded: (call, reason) => ended.push({ call, reason }),
    onError: (error) => errors.push(error),
  });

  const fixture: BridgeFixture = {
    gateway,
    signaling,
    peers,
    peerFactory,
    started,
    ended,
    errors,
    bridge,
    discoveryCalls,
    stop: async () => {
      await Promise.resolve()
        .then(() => bridge.stop())
        .catch(() => undefined);
      await gateway.stop();
    },
  };
  activeFixtures.push(fixture);

  await bridge.start();
  return fixture;
}

afterEach(async () => {
  while (activeFixtures.length > 0) {
    await activeFixtures.pop()!.stop();
  }
});

function audioFrame(fill: number): Uint8Array {
  const frame = new Uint8Array(FRAME_BYTES);
  frame.fill(fill);
  return frame;
}

describe("normalizeSpkiSha256", () => {
  const digest = "a".repeat(32) + "0123456789abcdef0123456789abcdef";

  it("accepts a plain 64 character hex digest", () => {
    const pin = normalizeSpkiSha256(digest);
    expect(pin.length).toBe(32);
    expect(pin.toString("hex")).toBe(digest);
  });

  it("strips a sha256: prefix", () => {
    expect(normalizeSpkiSha256(`sha256:${digest}`).toString("hex")).toBe(digest);
    expect(normalizeSpkiSha256(`SHA256:${digest.toUpperCase()}`).toString("hex")).toBe(digest);
  });

  it("strips colons from a colon separated uppercase fingerprint", () => {
    const colonized = (digest.toUpperCase().match(/.{2}/g) ?? []).join(":");
    expect(colonized).toContain(":");
    expect(normalizeSpkiSha256(colonized).toString("hex")).toBe(digest);
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeSpkiSha256(`  ${digest}\n`).toString("hex")).toBe(digest);
  });

  it("rejects truncated digests", () => {
    expect(() => normalizeSpkiSha256(digest.slice(0, 63))).toThrow(
      "Pinned SPKI SHA-256 must be a full 64-character hex digest",
    );
    expect(() => normalizeSpkiSha256("")).toThrow(/full 64-character hex digest/);
  });

  it("rejects non-hex characters and over-long digests", () => {
    expect(() => normalizeSpkiSha256(`${digest.slice(0, 63)}z`)).toThrow(/full 64-character/);
    expect(() => normalizeSpkiSha256(`${digest}00`)).toThrow(/full 64-character/);
    expect(() => normalizeSpkiSha256("not-a-fingerprint")).toThrow(/full 64-character/);
  });

  it("matches the SPKI digest the fixture gateway serves", () => {
    expect(normalizeSpkiSha256(pinnedSpkiHex).toString("hex")).toBe(pinnedSpkiHex);
    expect(pinnedSpkiHex).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("parseVocalisServerMessage", () => {
  it("parses a hello snapshot", () => {
    const parsed = parseVocalisServerMessage(JSON.stringify(HELLO));
    expect(parsed.type).toBe("hello");
    expect(parsed).toMatchObject({ rate: 48_000, channels: 1, frame_ms: 20, state: "idle" });
  });

  it("parses a hello snapshot with audio_control and optional limits", () => {
    const parsed = parseVocalisServerMessage(
      JSON.stringify({
        ...HELLO,
        state: "active",
        frame_bytes: 1920,
        max_message_bytes: 65_536,
        audio_control: { playback_volume: 0.8, playback_mute: false },
      }),
    );
    expect(parsed).toMatchObject({
      state: "active",
      frame_bytes: 1920,
      max_message_bytes: 65_536,
      audio_control: { playback_volume: 0.8, playback_mute: false },
    });
  });

  it("rejects a hello snapshot with the wrong format literal", () => {
    expect(() => parseVocalisServerMessage(JSON.stringify({ ...HELLO, format: "opus" }))).toThrow();
  });

  it("rejects a hello snapshot with an unknown usb audio state", () => {
    expect(() =>
      parseVocalisServerMessage(JSON.stringify({ ...HELLO, state: "recording" })),
    ).toThrow();
  });

  it("parses a state message", () => {
    expect(parseVocalisServerMessage('{"type":"state","state":"active"}')).toEqual({
      type: "state",
      state: "active",
    });
    expect(parseVocalisServerMessage('{"type":"state","state":"idle"}')).toMatchObject({
      state: "idle",
    });
  });

  it("rejects a state message with an unknown state", () => {
    expect(() => parseVocalisServerMessage('{"type":"state","state":"paused"}')).toThrow();
  });

  it("parses an audio_control message carrying a nested object", () => {
    const parsed = parseVocalisServerMessage(
      '{"type":"audio_control","audio_control":{"playback_volume":0.5,"capture_mute":true}}',
    );
    expect(parsed).toMatchObject({
      type: "audio_control",
      audio_control: { playback_volume: 0.5, capture_mute: true },
    });
  });

  it("parses an audio_control message with top level fields", () => {
    const parsed = parseVocalisServerMessage(
      '{"type":"audio_control","playback_volume":0.25,"playback_mute":false}',
    );
    expect(parsed).toMatchObject({ type: "audio_control", playback_volume: 0.25 });
  });

  it("rejects invalid JSON", () => {
    expect(() => parseVocalisServerMessage("{not json")).toThrow();
  });

  it("rejects non-object payloads", () => {
    expect(() => parseVocalisServerMessage("42")).toThrow(
      "Vocalis text frame must be a JSON object",
    );
    expect(() => parseVocalisServerMessage('"hello"')).toThrow(
      "Vocalis text frame must be a JSON object",
    );
    expect(() => parseVocalisServerMessage("null")).toThrow(
      "Vocalis text frame must be a JSON object",
    );
    expect(() => parseVocalisServerMessage("[]")).toThrow(
      "Vocalis text frame must be a JSON object",
    );
  });

  it("rejects a message without a type", () => {
    expect(() => parseVocalisServerMessage("{}")).toThrow(
      "Vocalis text frame missing message type",
    );
    expect(() => parseVocalisServerMessage('{"type":""}')).toThrow(
      "Vocalis text frame missing message type",
    );
    expect(() => parseVocalisServerMessage('{"type":7}')).toThrow(
      "Vocalis text frame missing message type",
    );
  });

  it("passes unknown but typed messages through", () => {
    expect(parseVocalisServerMessage('{"type":"future_feature","value":1}')).toMatchObject({
      type: "future_feature",
      value: 1,
    });
  });
});

describe("PhoneLineBridge cell-state gating", () => {
  it("starts zero Overseer calls for Vocalis USB state active while cellular is idle", async () => {
    const fixture = await startBridge();

    fixture.gateway.sendText({ type: "state", state: "active" });
    for (let i = 0; i < 5; i += 1) fixture.gateway.sendBinary(audioFrame(0x11 + i));

    // The frames really arrived over the pinned TLS gateway...
    await until(
      () => fixture.bridge.gateway.health.captureFramesReceived === 5,
      "five Vocalis capture frames",
    );
    // ...and then had nowhere to go, because no cellular call is active.
    await flush(150);

    expect(fixture.bridge.currentCellularState).toBe("idle");
    expect(fixture.signaling.createCalls).toHaveLength(0);
    expect(fixture.peers).toHaveLength(0);
    expect(fixture.started).toHaveLength(0);
    expect(fixture.bridge.currentCall).toBeNull();
    expect(fixture.bridge.gateway.health.usbAudioState).toBe("active");
    expect(fixture.bridge.gateway.health.playbackFramesSent).toBe(0);
  });

  it("prewarms local peer and SDP offer on cellular ringing WITHOUT calling POST /v1/openai/calls while gating 100% of capture and model playback frames until active", async () => {
    const fixture = await startBridge();

    await fixture.bridge.handleCellularCallState({
      state: "ringing",
      callId: "cell-call-1",
      callerNumber: "+15551234567",
      direction: "inbound",
    });

    // S1: Local peer + SDP offer prewarmed during ringing, ZERO POST /v1/openai/calls yet!
    expect(fixture.bridge.currentCellularState).toBe("ringing");
    expect(fixture.signaling.createCalls).toHaveLength(0);
    expect(fixture.peers).toHaveLength(1);
    expect(fixture.peers[0]!.offers).toBe(1);
    expect(fixture.peers[0]!.answers).toHaveLength(0);
    expect(fixture.started).toHaveLength(0);
    expect(fixture.bridge.currentCall).toBeNull();
    expect(fixture.bridge.mediaGate).toMatchObject({
      mediaGateOpen: false,
      txMuted: true,
      rxMuted: true,
      prewarmedCallId: "cell-call-1",
    });

    // Capture audio arriving during ringing MUST be dropped at the media gate.
    fixture.gateway.sendBinary(audioFrame(0x21));
    await until(
      () => fixture.bridge.gateway.health.captureFramesReceived === 1,
      "one capture frame while ringing",
    );
    // Model audio arriving during ringing MUST also be dropped at the media gate.
    fixture.peers[0]!.emitModelAudio(audioFrame(0x42));
    await flush(100);

    expect(fixture.peers[0]!.callerAudio).toHaveLength(0);
    expect(fixture.gateway.connection.binaryFrames).toHaveLength(0);
    expect(fixture.bridge.gateway.health.playbackFramesSent).toBe(0);
    expect(fixture.bridge.mediaGate.droppedPreActiveCaptureFrames).toBe(1);
    expect(fixture.bridge.mediaGate.droppedPreActivePlaybackFrames).toBe(1);

    // Missed / rejected before ACTIVE cleanly aborts local peer without ever calling createCall or endCall.
    await fixture.bridge.handleCellularCallState({ state: "ended", callId: "cell-call-1" });
    expect(fixture.peers[0]!.closed).toBe(true);
    expect(fixture.signaling.createCalls).toHaveLength(0);
    expect(fixture.signaling.endCalls).toHaveLength(0);
    expect(fixture.started).toHaveLength(0);
    expect(fixture.bridge.mediaGate.prewarmedCallId).toBeNull();
    expect(fixture.bridge.mediaGate.mediaGateOpen).toBe(false);
  });

  it("skips bridge ringing prewarm when Android native audio is available in auto mode and reuses prewarmed peer when callId is omitted (S7)", async () => {
    const fixture = await startBridge();

    // Native audio available in auto mode -> bridge MUST NOT prewarm a duplicate peer!
    await fixture.bridge.handleCellularCallState({
      state: "ringing",
      callId: "native-avail-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      audioBackend: "auto",
      nativeAudio: {
        mode: "shizuku",
        available: true,
        active: false,
      },
    });
    expect(fixture.peers).toHaveLength(0);
    expect(fixture.signaling.createCalls).toHaveLength(0);
    expect(fixture.bridge.mediaGate.prewarmedCallId).toBeNull();

    // Explicit vocalis backend -> prewarms locally even if nativeAudio.available is true,
    // and repeated ringing updates without callId reuse the same prewarmed peer without churn!
    await fixture.bridge.handleCellularCallState({
      state: "ringing",
      callerNumber: "+34669910242",
      direction: "inbound",
      audioBackend: "vocalis",
      nativeAudio: {
        mode: "shizuku",
        available: true,
        active: false,
      },
    });
    const firstPrewarmId = fixture.bridge.mediaGate.prewarmedCallId;
    expect(firstPrewarmId).not.toBeNull();
    expect(fixture.peers).toHaveLength(1);

    await fixture.bridge.handleCellularCallState({
      state: "ringing",
      callerNumber: "+34669910242",
      direction: "inbound",
      audioBackend: "vocalis",
    });
    expect(fixture.peers).toHaveLength(1);
    expect(fixture.bridge.mediaGate.prewarmedCallId).toBe(firstPrewarmId);
  });

  it("can disable ringing prewarm explicitly so signaling waits strictly for active", async () => {
    const gateway = new FakeVocalisGateway();
    await gateway.start();
    const signaling = new FakeSignalingClient();
    const peers: FakePeer[] = [];
    const bridge = new PhoneLineBridge({
      vocalis: {
        deviceId: DEVICE_ID,
        pinnedSpkiSha256: gateway.pin,
        bearerToken: BEARER_TOKEN,
        discovery: {
          discover: async (deviceId) => ({
            deviceId,
            ipv4: "127.0.0.1",
            port: gateway.listenPort,
            host: "vocalis.local",
          }),
        },
        cache: new Ipv4EndpointCache(),
        connectTimeoutMs: GIVE_UP_MS,
        autoReconnect: false,
      },
      signaling,
      peerFactory: {
        createPeer() {
          const peer = new FakePeer();
          peers.push(peer);
          return peer;
        },
      },
      allocateSession: () => ({ ...SIGNALING_SESSION }),
      prewarmOnRinging: false,
    });
    await bridge.start();
    try {
      await bridge.handleCellularCallState({
        state: "ringing",
        callId: "cell-no-prewarm",
        callerNumber: "+15551234567",
        direction: "inbound",
      });
      expect(signaling.createCalls).toHaveLength(0);
      expect(peers).toHaveLength(0);
      expect(bridge.currentCall).toBeNull();
    } finally {
      await bridge.stop();
      await gateway.stop();
    }
  });

  it("starts exactly one call on cellular active with strict phone_call invariants", async () => {
    const fixture = await startBridge();

    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "cell-call-1",
      callerNumber: "+15551234567",
      direction: "inbound",
    });

    expect(fixture.signaling.createCalls).toHaveLength(1);
    const request = fixture.signaling.createCalls[0]!;
    expect(request.sessionId).toBe(SIGNALING_SESSION.sessionId);
    expect(request.connectionEpoch).toBe(SIGNALING_SESSION.connectionEpoch);
    expect(request.sessionChannel).toBe("phone_call");
    expect(request.recordCalls).toBe(false);
    expect(request.callerNumber).toBe("+15551234567");
    expect(request.callDirection).toBe("inbound");
    expect(request.sdp.startsWith("v=0")).toBe(true);

    const call = fixture.bridge.currentCall;
    expect(call).not.toBeNull();
    expect(call).toMatchObject({
      callId: "cell-call-1",
      sessionId: SIGNALING_SESSION.sessionId,
      connectionEpoch: SIGNALING_SESSION.connectionEpoch,
      callerNumber: "+15551234567",
      callDirection: "inbound",
      callerFramesForwarded: 0,
      modelFramesForwarded: 0,
    });
    expect(fixture.started).toHaveLength(1);
    expect(fixture.started[0]?.callId).toBe("cell-call-1");
    expect(fixture.peers).toHaveLength(1);
    expect(fixture.peers[0]!.answers).toEqual([ANSWER_SDP]);
    expect(fixture.errors).toEqual([]);

    // The upgrade request used the pinned SNI and bearer token, never a browser Origin header.
    const upgrade = fixture.gateway.connection.upgradeRequest;
    expect(upgrade).toContain("GET /gateway HTTP/1.1");
    expect(upgrade).toContain("Host: vocalis.local");
    expect(upgrade).toContain(`Authorization: Bearer ${BEARER_TOKEN}`);
    expect(upgrade.toLowerCase()).not.toContain("origin:");
  });

  it("forwards caller and model audio bidirectionally during an active call", async () => {
    const fixture = await startBridge();
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "cell-call-1",
      callerNumber: "+15551234567",
      direction: "inbound",
    });
    const peer = fixture.peers[0]!;

    // Caller -> model: Vocalis 48 kHz frames arrive as byte-identical peer audio.
    const callerFrameA = audioFrame(0x30);
    const callerFrameB = audioFrame(0x55);
    fixture.gateway.sendBinary(callerFrameA);
    fixture.gateway.sendBinary(callerFrameB);
    await until(() => peer.callerAudio.length === 2, "two forwarded caller frames");

    expect(peer.callerAudio[0]).toEqual(callerFrameA);
    expect(peer.callerAudio[1]).toEqual(callerFrameB);
    expect(peer.callerAudio[0]!.byteLength).toBe(1920);
    expect(fixture.bridge.currentCall?.callerFramesForwarded).toBe(2);

    // Model -> caller: 48 kHz model audio is re-framed to exact 1920 byte Vocalis frames.
    expect(peer.modelAudioListenerCount).toBe(1);
    const modelAudio = new Uint8Array(1920);
    for (let i = 0; i < modelAudio.length; i += 1) modelAudio[i] = i % 200;
    peer.emitModelAudio(modelAudio);

    await until(
      () => fixture.gateway.connection.binaryFrames.length === 1,
      "one playback frame at Vocalis",
    );
    expect(fixture.gateway.connection.binaryFrames[0]).toEqual(modelAudio);
    expect(fixture.bridge.currentCall?.modelFramesForwarded).toBe(1);
    expect(fixture.bridge.gateway.health.playbackFramesSent).toBe(1);

    // Partial model audio is buffered until a whole 20 ms frame exists.
    peer.emitModelAudio(new Uint8Array(960));
    await flush(80);
    expect(fixture.gateway.connection.binaryFrames).toHaveLength(1);
    peer.emitModelAudio(new Uint8Array(960));
    await until(
      () => fixture.gateway.connection.binaryFrames.length === 2,
      "coalesced second playback frame",
    );
    expect(fixture.gateway.connection.binaryFrames[1]!.byteLength).toBe(1920);
    expect(fixture.bridge.currentCall?.modelFramesForwarded).toBe(2);
  });

  it("closes the peer and ends the Overseer call on cellular ended", async () => {
    const fixture = await startBridge();
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "cell-call-1",
      callerNumber: "+15551234567",
      direction: "inbound",
    });
    const peer = fixture.peers[0]!;

    await fixture.bridge.handleCellularCallState({ state: "ended", callId: "cell-call-1" });

    expect(peer.closed).toBe(true);
    expect(peer.modelAudioListenerCount).toBe(0);
    expect(fixture.signaling.endCalls).toEqual([
      {
        sessionId: SIGNALING_SESSION.sessionId,
        connectionEpoch: SIGNALING_SESSION.connectionEpoch,
      },
    ]);
    expect(fixture.ended).toHaveLength(1);
    expect(fixture.ended[0]?.reason).toBe("cellular_ended");
    expect(fixture.ended[0]?.call.callId).toBe("cell-call-1");
    expect(fixture.bridge.currentCall).toBeNull();
    expect(fixture.bridge.currentCellularState).toBe("ended");

    // Audio that arrives after hangup is dropped on the floor.
    fixture.gateway.sendBinary(audioFrame(0x66));
    await until(
      () => fixture.bridge.gateway.health.captureFramesReceived === 1,
      "post-hangup capture frame",
    );
    await flush(80);
    expect(peer.callerAudio).toHaveLength(0);
  });

  it("ends the Overseer call on cellular idle", async () => {
    const fixture = await startBridge();
    await fixture.bridge.handleCellularCallState({ state: "active", callId: "cell-call-1" });

    await fixture.bridge.handleCellularCallState({ state: "idle" });

    expect(fixture.peers[0]!.closed).toBe(true);
    expect(fixture.signaling.endCalls).toHaveLength(1);
    expect(fixture.ended[0]?.reason).toBe("cellular_idle");
    expect(fixture.bridge.currentCall).toBeNull();
  });

  it("ignores repeated active events for the same cellular call", async () => {
    const fixture = await startBridge();
    const event: CellularCallStateEvent = { state: "active", callId: "cell-call-1" };

    await fixture.bridge.handleCellularCallState(event);
    await fixture.bridge.handleCellularCallState(event);
    await fixture.bridge.handleCellularCallState({ state: "active", callId: "cell-call-1" });

    expect(fixture.signaling.createCalls).toHaveLength(1);
    expect(fixture.peers).toHaveLength(1);
    expect(fixture.signaling.endCalls).toHaveLength(0);
    expect(fixture.started).toHaveLength(1);
  });

  it("replaces the bridge when a different cellular call goes active", async () => {
    const fixture = await startBridge();

    await fixture.bridge.handleCellularCallState({ state: "active", callId: "cell-call-1" });
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "cell-call-2",
      callerNumber: "+15559876543",
      direction: "outbound",
    });

    expect(fixture.signaling.createCalls).toHaveLength(2);
    expect(fixture.peers).toHaveLength(2);
    expect(fixture.peers[0]!.closed).toBe(true);
    expect(fixture.signaling.endCalls).toHaveLength(1);
    expect(fixture.ended[0]?.reason).toBe("replaced_by_new_cellular_call");
    expect(fixture.bridge.currentCall?.callId).toBe("cell-call-2");
    expect(fixture.bridge.currentCall?.callDirection).toBe("outbound");
    expect(fixture.signaling.createCalls[1]?.recordCalls).toBe(false);
    expect(fixture.signaling.createCalls[1]?.sessionChannel).toBe("phone_call");
  });

  it("surfaces a signaling failure without stranding the call", async () => {
    const fixture = await startBridge();
    fixture.signaling.createCallError = new Error("overseerd refused the call");

    await expect(
      fixture.bridge.handleCellularCallState({ state: "active", callId: "cell-call-1" }),
    ).rejects.toThrow("overseerd refused the call");

    expect(fixture.errors.map((error) => error.message)).toContain("overseerd refused the call");
    expect(fixture.peers[0]!.closed).toBe(true);
    expect(fixture.bridge.currentCall).toBeNull();
    expect(fixture.started).toHaveLength(0);
    expect(fixture.bridge.currentCellularState).toBe("active");
  });

  it("keeps the WebRTC call while Vocalis reconnects and resets playback framing", async () => {
    const fixture = await startBridge();
    await fixture.bridge.handleCellularCallState({ state: "active", callId: "cell-call-1" });
    const peer = fixture.peers[0]!;

    fixture.gateway.connection.socket.destroy();
    await until(() => peer.closed === false && fixture.bridge.currentCall !== null, "call alive");
    await flush(100);

    expect(fixture.bridge.currentCall?.callId).toBe("cell-call-1");
    expect(fixture.signaling.endCalls).toHaveLength(0);
    expect(peer.closed).toBe(false);
  });

  it("stops cleanly and hangs up an in-flight call", async () => {
    const fixture = await startBridge();
    await fixture.bridge.handleCellularCallState({ state: "active", callId: "cell-call-1" });

    await fixture.bridge.stop();

    expect(fixture.peers[0]!.closed).toBe(true);
    expect(fixture.signaling.endCalls).toHaveLength(1);
    expect(fixture.bridge.currentCall).toBeNull();
    expect(fixture.bridge.gateway.health.status).toBe("disconnected");
  });
});

type CapturedHttpRequest = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
};

type HttpReply = { status: number; body: string; contentType?: string };

/**
 * Runs `fn` against a real loopback HTTP server standing in for `overseerd`, capturing every
 * request so tests can inspect the exact JSON that reaches the wire.
 */
async function withHttpServer(
  reply: HttpReply | ((request: CapturedHttpRequest) => HttpReply),
  fn: (context: { baseUrl: string; requests: CapturedHttpRequest[] }) => Promise<void>,
): Promise<void> {
  const requests: CapturedHttpRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const captured: CapturedHttpRequest = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(captured);
      const resolved = typeof reply === "function" ? reply(captured) : reply;
      response.writeHead(resolved.status, {
        "Content-Type": resolved.contentType ?? "application/json",
        "Content-Length": Buffer.byteLength(resolved.body),
      });
      response.end(resolved.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn({ baseUrl: `http://127.0.0.1:${port}`, requests });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const CREATE_REQUEST: OverseerCallCreateRequest = {
  sessionId: "session-1",
  connectionEpoch: 3,
  sdp: "v=0\r\n",
  sessionChannel: "phone_call",
  callerNumber: null,
  callDirection: "inbound",
  recordCalls: false,
};

const ANSWER_REPLY: HttpReply = { status: 200, body: JSON.stringify({ answerSdp: ANSWER_SDP }) };

describe("createHttpOverseerSignalingClient", () => {
  it("POSTs strict phone_call / recordCalls:false payloads on the wire", async () => {
    await withHttpServer(ANSWER_REPLY, async ({ baseUrl, requests }) => {
      const client = createHttpOverseerSignalingClient({
        // A trailing slash must not double up the path.
        baseUrl: `${baseUrl}/`,
        bearerToken: "overseer-bearer",
      });

      // Deliberately cast an unsafe request through to prove the wire payload is re-enforced.
      const unsafe = {
        ...CREATE_REQUEST,
        sessionChannel: "standard",
        recordCalls: true,
        callerNumber: "+15551234567",
      } as unknown as OverseerCallCreateRequest;

      expect(await client.createCall(unsafe)).toEqual({ answerSdp: ANSWER_SDP });

      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.method).toBe("POST");
      expect(request.url).toBe("/v1/openai/calls");
      expect(request.headers.authorization).toBe("Bearer overseer-bearer");
      expect(request.headers["content-type"]).toBe("application/json");

      const body = JSON.parse(request.body) as Record<string, unknown>;
      expect(body).toEqual({
        sessionId: "session-1",
        connectionEpoch: 3,
        sdp: "v=0\r\n",
        sessionChannel: "phone_call",
        callerNumber: "+15551234567",
        callDirection: "inbound",
        recordCalls: false,
      });
      expect(request.body).toContain('"recordCalls":false');
      expect(request.body).toContain('"sessionChannel":"phone_call"');
      expect(request.body).not.toContain('"standard"');
      expect(request.body).not.toContain('"recordCalls":true');
    });
  });

  it("omits Authorization when no bearer token is configured", async () => {
    await withHttpServer(ANSWER_REPLY, async ({ baseUrl, requests }) => {
      const client = createHttpOverseerSignalingClient({ baseUrl });
      await client.createCall({
        ...CREATE_REQUEST,
        callerNumber: "+15551234567",
        callDirection: "outbound",
      });

      expect(requests[0]!.headers.authorization).toBeUndefined();
      expect(JSON.parse(requests[0]!.body)).toMatchObject({
        callerNumber: "+15551234567",
        callDirection: "outbound",
        recordCalls: false,
        sessionChannel: "phone_call",
      });
    });
  });

  it("DELETEs the call with session identity", async () => {
    await withHttpServer(
      { status: 200, body: JSON.stringify({ closed: true }) },
      async ({ baseUrl, requests }) => {
        const client = createHttpOverseerSignalingClient({ baseUrl, bearerToken: "token" });

        expect(await client.endCall({ sessionId: "session-3", connectionEpoch: 4 })).toEqual({
          closed: true,
        });

        expect(requests[0]!.method).toBe("DELETE");
        expect(requests[0]!.url).toBe("/v1/openai/calls");
        expect(requests[0]!.headers.authorization).toBe("Bearer token");
        expect(JSON.parse(requests[0]!.body)).toEqual({
          sessionId: "session-3",
          connectionEpoch: 4,
        });
      },
    );
  });

  it("reports a closed:false acknowledgement faithfully", async () => {
    await withHttpServer(
      { status: 200, body: JSON.stringify({ closed: "yes" }) },
      async ({ baseUrl }) => {
        const client = createHttpOverseerSignalingClient({ baseUrl });
        expect(await client.endCall({ sessionId: "s", connectionEpoch: 1 })).toEqual({
          closed: false,
        });
      },
    );
  });

  it("rejects when Overseer answers with an error status", async () => {
    await withHttpServer(
      { status: 429, body: "too many calls", contentType: "text/plain" },
      async ({ baseUrl }) => {
        const client = createHttpOverseerSignalingClient({ baseUrl });
        await expect(client.createCall(CREATE_REQUEST)).rejects.toThrow(
          /Overseer POST \/v1\/openai\/calls failed \(429\): too many calls/,
        );
        await expect(client.endCall({ sessionId: "s", connectionEpoch: 1 })).rejects.toThrow(
          /Overseer DELETE \/v1\/openai\/calls failed \(429\)/,
        );
      },
    );
  });

  it("rejects an answerSdp that is not an SDP answer", async () => {
    await withHttpServer(
      { status: 200, body: JSON.stringify({ answerSdp: "not-sdp" }) },
      async ({ baseUrl }) => {
        const client = createHttpOverseerSignalingClient({ baseUrl });
        await expect(client.createCall(CREATE_REQUEST)).rejects.toThrow(
          "Overseer POST /v1/openai/calls returned invalid answerSdp",
        );
      },
    );
  });

  it("rejects a success response missing answerSdp", async () => {
    await withHttpServer({ status: 200, body: "{}" }, async ({ baseUrl }) => {
      const client = createHttpOverseerSignalingClient({ baseUrl });
      await expect(client.createCall(CREATE_REQUEST)).rejects.toThrow(/invalid answerSdp/);
    });
  });

  it("parses optional outputGainDb from createCall and posts bridge health summaries", async () => {
    await withHttpServer(
      {
        status: 200,
        body: JSON.stringify({
          answerSdp: "v=0\r\ns=marta-answer\r\n",
          outputGainDb: 5.5,
        }),
      },
      async ({ baseUrl, requests }) => {
        const client = createHttpOverseerSignalingClient({
          baseUrl,
          bearerToken: "admin-token",
        });

        const created = await client.createCall(CREATE_REQUEST);
        expect(created).toEqual({
          answerSdp: "v=0\r\ns=marta-answer\r\n",
          outputGainDb: 5.5,
        });

        await client.reportBridgeHealth?.({
          status: "connected",
          resolvedIp: "192.168.1.140",
          port: 8060,
          usingCachedIp: true,
          usbAudioState: "active",
          lastHelloAt: "2026-12-19T10:00:00.000Z",
          reconnectCount: 2,
          captureFramesReceived: 10,
          playbackFramesSent: 12,
          audioControl: null,
          lastError: "x".repeat(700),
        });

        expect(requests).toHaveLength(2);
        expect(requests[1]).toMatchObject({
          method: "POST",
          url: "/v1/phone-line/bridge-health",
        });
        expect(requests[1]?.headers.authorization).toBe("Bearer admin-token");
        const healthBody = JSON.parse(requests[1]!.body) as Record<string, unknown>;
        expect(healthBody).toMatchObject({
          status: "connected",
          usingCachedIp: true,
          usbAudioState: "active",
          reconnectCount: 2,
        });
        expect((healthBody.lastError as string).length).toBe(500);
      },
    );
  });
});

describe("PhoneLineBridge outputGainDb, session release, and shutdown health flush", () => {
  it("applies createCall outputGainDb before applyAnswer, releases control session on failure and teardown, and flushes disconnected health on stop", async () => {
    const order: string[] = [];
    let releasedCount = 0;
    const reportedHealth: string[] = [];

    const fixture = await startBridge({
      allocateSession: () => ({
        sessionId: "phone-line-gain-test",
        connectionEpoch: 1,
        release: () => {
          releasedCount += 1;
        },
      }),
      signaling: {
        async createCall() {
          return { answerSdp: "v=0\r\ns=answer\r\n", outputGainDb: 5.5 };
        },
        async endCall() {
          return { closed: true };
        },
        async reportBridgeHealth(health) {
          reportedHealth.push(health.status);
        },
      },
      peerFactory: {
        createPeer() {
          return {
            sampleRate: 48_000,
            async createOffer() {
              return "v=0\r\ns=offer\r\n";
            },
            setOutputGainDb(gainDb) {
              order.push(`gain:${gainDb}`);
            },
            async applyAnswer() {
              order.push("applyAnswer");
            },
            pushCallerAudio() {},
            onModelAudio() {
              return () => {};
            },
            close() {},
          };
        },
      },
    });

    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "gain-call-1",
      callerNumber: "+34611222333",
      direction: "inbound",
    });
    expect(order).toEqual(["gain:5.5", "applyAnswer"]);

    await fixture.bridge.handleCellularCallState({ state: "ended", callId: "gain-call-1" });
    expect(releasedCount).toBe(1);

    await fixture.bridge.stop();
    expect(reportedHealth.at(-1)).toBe("disconnected");
  });

  it("releases the allocated control session when createCall fails", async () => {
    let released = false;
    const fixture = await startBridge({
      allocateSession: () => ({
        sessionId: "phone-line-fail-test",
        connectionEpoch: 1,
        release: () => {
          released = true;
        },
      }),
      signaling: {
        async createCall() {
          throw new Error("signaling failed");
        },
        async endCall() {
          return { closed: true };
        },
      },
    });

    await expect(
      fixture.bridge.handleCellularCallState({
        state: "active",
        callId: "fail-call-1",
        callerNumber: "+34611222333",
        direction: "inbound",
      }),
    ).rejects.toThrow("signaling failed");
    expect(released).toBe(true);
  });

  it("does not hang stop() when a bridge-health report stalls indefinitely", async () => {
    const gateway = new FakeVocalisGateway();
    await gateway.start();
    const bridge = new PhoneLineBridge({
      vocalis: {
        deviceId: DEVICE_ID,
        pinnedSpkiSha256: gateway.pin,
        bearerToken: BEARER_TOKEN,
        discovery: {
          discover: async (deviceId) => ({
            deviceId,
            ipv4: "127.0.0.1",
            port: gateway.listenPort,
            host: "vocalis.local",
          }),
        },
        cache: new Ipv4EndpointCache(),
        connectTimeoutMs: GIVE_UP_MS,
        autoReconnect: false,
      },
      signaling: {
        async createCall() {
          return { answerSdp: ANSWER_SDP };
        },
        async endCall() {
          return { closed: true };
        },
        reportBridgeHealth() {
          return new Promise<void>(() => {
            // Intentionally never resolves to simulate a wedged daemon socket.
          });
        },
      },
      peerFactory: {
        createPeer: () => new FakePeer(),
      },
      allocateSession: () => ({ ...SIGNALING_SESSION }),
      healthFlushTimeoutMs: 50,
    });
    await bridge.start();
    await arrival(bridge.stop(), "the bridge to stop");
    await gateway.stop();
  });

  it("yields cleanly and never opens a duplicate OpenAI session when nativeAudio.active is true", async () => {
    let allocatedCount = 0;
    let createCallCount = 0;
    let endCallCount = 0;

    const fixture = await startBridge({
      allocateSession: () => {
        allocatedCount += 1;
        return { ...SIGNALING_SESSION };
      },
      signaling: {
        async createCall() {
          createCallCount += 1;
          return { answerSdp: ANSWER_SDP };
        },
        async endCall() {
          endCallCount += 1;
          return { closed: true };
        },
      },
    });

    // 1. Active call already owned by native Shizuku audio -> Vocalis yields without signaling.
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "native-call-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      nativeAudio: {
        mode: "shizuku",
        available: true,
        active: true,
        txStrategy: "usage_media_incall_music",
      },
    });
    expect(allocatedCount).toBe(0);
    expect(createCallCount).toBe(0);
    expect(fixture.bridge.currentCall).toBeNull();

    // 2. Call starts on Vocalis (nativeAudio.active: false), then native takes over -> tears down Vocalis cleanly.
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "vocalis-call-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      nativeAudio: {
        mode: "shizuku",
        available: true,
        active: false,
      },
    });
    expect(allocatedCount).toBe(1);
    expect(createCallCount).toBe(1);
    expect(fixture.bridge.currentCall?.callId).toBe("vocalis-call-1");

    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "vocalis-call-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      nativeAudio: {
        mode: "priv_app",
        available: true,
        active: true,
        txStrategy: "usage_call_assistant",
      },
    });
    expect(endCallCount).toBe(1);
    expect(fixture.ended.map((entry) => entry.reason)).toEqual(["yielded_to_native_audio"]);
    expect(fixture.bridge.currentCall).toBeNull();

    await fixture.bridge.stop();
  });

  it("yields cleanly when audioBackend is explicitly native even if nativeAudio.active is false", async () => {
    let createCallCount = 0;
    let endCallCount = 0;

    const fixture = await startBridge({
      signaling: {
        async createCall() {
          createCallCount += 1;
          return { answerSdp: ANSWER_SDP };
        },
        async endCall() {
          endCallCount += 1;
          return { closed: true };
        },
      },
    });

    // 1. Native-only selected while nativeAudio.active is false -> Vocalis MUST NOT hijack the call.
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "native-only-call-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      nativeAudio: {
        mode: "unavailable",
        available: false,
        active: false,
        audioBackend: "native",
        reason: "shizuku_not_running",
      },
    });
    expect(createCallCount).toBe(0);
    expect(fixture.bridge.currentCall).toBeNull();

    // 2. Call active on Vocalis in auto mode, then user switches audioBackend to native -> tears down Vocalis.
    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "auto-call-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      nativeAudio: {
        mode: "unavailable",
        available: false,
        active: false,
        audioBackend: "auto",
      },
    });
    expect(createCallCount).toBe(1);
    expect(fixture.bridge.currentCall?.callId).toBe("auto-call-1");

    await fixture.bridge.handleCellularCallState({
      state: "active",
      callId: "auto-call-1",
      callerNumber: "+34669910242",
      direction: "inbound",
      nativeAudio: {
        mode: "unavailable",
        available: false,
        active: false,
        audioBackend: "native",
      },
    });
    expect(endCallCount).toBe(1);
    expect(fixture.ended.map((entry) => entry.reason)).toEqual(["yielded_to_native_only_backend"]);
    expect(fixture.bridge.currentCall).toBeNull();

    await fixture.bridge.stop();
  });

  it("promotes a ringing-prewarmed local peer on active (calling createCall strictly on active), avoids false TX stall during quiet listening, and fires automatic duplex watchdog", async () => {
    const reports: unknown[] = [];
    let clockMs = 10_000;
    const gateway = new FakeVocalisGateway();
    await gateway.start();
    const signaling = new FakeSignalingClient();
    const reportedMetrics: Array<Record<string, unknown>> = [];
    const stallEvents: string[] = [];
    const peers: FakePeer[] = [];

    const bridge = new PhoneLineBridge({
      vocalis: {
        deviceId: DEVICE_ID,
        pinnedSpkiSha256: gateway.pin,
        bearerToken: BEARER_TOKEN,
        discovery: {
          discover: async (deviceId) => ({
            deviceId,
            ipv4: "127.0.0.1",
            port: gateway.listenPort,
            host: "vocalis.local",
          }),
        },
        cache: new Ipv4EndpointCache(),
        connectTimeoutMs: GIVE_UP_MS,
        autoReconnect: false,
      },
      signaling: {
        createCall: (req) => {
          clockMs += 15;
          return signaling.createCall(req);
        },
        endCall: (req) => signaling.endCall(req),
        reportCallLatencyMetrics: (metrics) => {
          reportedMetrics.push(metrics as unknown as Record<string, unknown>);
        },
      },
      peerFactory: {
        createPeer() {
          clockMs += 180;
          const peer = new FakePeer();
          peers.push(peer);
          return peer;
        },
      },
      allocateSession: () => ({
        ...SIGNALING_SESSION,
        reportSpeech(report) {
          reports.push(report);
          if (report.phase === "start") throw new Error("control disconnected");
        },
      }),
      nowMs: () => clockMs,
      silenceHoldMs: 200,
      duplexStallThresholdMs: 3_000,
      duplexCheckIntervalMs: 25,
      onDuplexStall: (reason) => stallEvents.push(reason),
    });

    await bridge.start();
    try {
      // 1. Ringing starts local-only prewarm (peer + offer gathered); ZERO createCall before ACTIVE!
      await bridge.handleCellularCallState({
        state: "ringing",
        callId: "prewarm-call-1",
        callerNumber: "+34669910242",
        direction: "inbound",
      });
      expect(signaling.createCalls).toHaveLength(0);
      expect(peers).toHaveLength(1);
      expect(peers[0]!.offers).toBe(1);
      expect(bridge.mediaGate.mediaGateOpen).toBe(false);

      // 2. Call transitions to ACTIVE 1000ms later -> reuses prewarmed peer + offer and calls createCall ONCE!
      clockMs += 1_000;
      await bridge.handleCellularCallState({
        state: "active",
        callId: "prewarm-call-1",
        callerNumber: "+34669910242",
        direction: "inbound",
      });
      expect(signaling.createCalls).toHaveLength(1);
      expect(signaling.createCalls[0]!.recordCalls).toBe(false);
      expect(peers).toHaveLength(1);
      expect(peers[0]!.offers).toBe(1);
      expect(bridge.currentCall?.prewarmed).toBe(true);
      expect(bridge.currentCall?.mediaGateOpen).toBe(true);
      expect(bridge.mediaGate.mediaGateOpen).toBe(true);

      // Helper to build a speech-energy 20 ms 48kHz PCM16 frame (amplitude 4000) or digital silence.
      const speechFrame = new Uint8Array(FRAME_BYTES);
      const speechView = new DataView(speechFrame.buffer);
      for (let i = 0; i < FRAME_BYTES; i += 2) speechView.setInt16(i, 4000, true);
      const silenceFrame = new Uint8Array(FRAME_BYTES);

      // 3. First assistant greeting frame 250ms after ACTIVE -> records activeToFirstGreetingMs = 265 (15ms createCall + 250ms).
      clockMs += 250;
      peers[0]!.emitModelAudio(speechFrame);
      await until(() => gateway.connection.binaryFrames.length >= 1, "greeting frame");

      // 4. Caller barges in 100ms into assistant speech, assistant drops to silence 250ms later -> barge-in latency!
      clockMs += 100;
      const heard = clockMs;
      gateway.sendBinary(speechFrame);
      await until(() => peers[0]!.callerAudio.length >= 1, "barge-in caller frame");
      clockMs += 250;
      peers[0]!.emitModelAudio(silenceFrame);
      await until(() => gateway.connection.binaryFrames.length >= 2, "assistant silence frame");

      // 5. S6: Quiet listening for 5s while caller keeps sending RX frames -> MUST NOT false-fire duplex_tx_stalled!
      clockMs += 250;
      gateway.sendBinary(silenceFrame);
      await until(() => peers[0]!.callerAudio.length >= 2, "caller silence frame");
      clockMs += 320;
      peers[0]!.emitModelAudio(speechFrame);
      await until(() => gateway.connection.binaryFrames.length >= 3, "assistant reply frame");
      for (let i = 0; i < 4; i += 1) {
        clockMs += 1_500;
        gateway.sendBinary(silenceFrame);
        await until(() => peers[0]!.callerAudio.length >= 3 + i, "quiet listening rx frame");
      }
      expect(bridge.checkDuplexHealth()).toBeNull();
      expect(stallEvents).toEqual([]);

      // 6. Real RX stall (3500ms without capture frames) -> automatic watchdog timer fires duplex_rx_stalled!
      clockMs += 3_500;
      await until(() => stallEvents.length === 1, "automatic duplex watchdog stall event");
      expect(stallEvents).toEqual(["duplex_rx_stalled"]);

      await bridge.handleCellularCallState({ state: "ended", callId: "prewarm-call-1" });
      await bridge.stop();

      expect(reportedMetrics).toHaveLength(1);
      const metrics = reportedMetrics[0]!;
      expect(metrics.callId).toBe("prewarm-call-1");
      expect(metrics.ringToPrewarmReadyMs).toBe(180);
      expect(metrics.activeToMediaGateOpenMs).toBe(15);
      expect(metrics.activeToFirstGreetingMs).toBe(265);
      const identity = { type: "client.owner-speech", ...SIGNALING_SESSION };
      const quiet = (atMs: number) => ({ ...identity, phase: "quiet", atMs, detectedAtMs: atMs });
      expect(reports).toEqual([
        { ...identity, phase: "start", atMs: heard - 20, detectedAtMs: heard },
        { ...identity, phase: "end", atMs: heard, detectedAtMs: heard + 500 },
        ...[1, 2, 3, 4].map((i) => quiet(heard + 820 + i * 1500)),
      ]);
      expect(metrics.bargeInLatencyMs).toEqual([250]);
      expect(metrics.turnLatencyMs).toEqual([820]);
      expect(metrics.duplexFallbackTriggered).toBe(true);
      expect(metrics.duplexFailureReason).toBe("duplex_rx_stalled");
      expect(metrics.recordCalls).toBe(false);
    } finally {
      await bridge.stop().catch(() => undefined);
      await gateway.stop();
    }
  });
});

describe("parseBridgeCliEnv", () => {
  const validEnv = {
    SKYPHONE_VOCALIS_DEVICE_ID: "px8a1",
    SKYPHONE_VOCALIS_SPKI_SHA256: "a".repeat(64),
    SKYPHONE_VOCALIS_BEARER_TOKEN: "bridge-token",
  };

  it("parses a complete environment with defaults", () => {
    const config = parseBridgeCliEnv(validEnv);
    expect(config).toEqual({
      deviceId: "px8a1",
      pinnedSpkiSha256: "a".repeat(64),
      bearerToken: "bridge-token",
      overseerUrl: "http://127.0.0.1:43123",
      sni: "vocalis.local",
      callStatePollMs: 250,
    });
    expect("ipv4CachePath" in config).toBe(false);
  });

  it("trims whitespace and honours optional overrides", () => {
    const config = parseBridgeCliEnv({
      SKYPHONE_VOCALIS_DEVICE_ID: "  px8a1  ",
      SKYPHONE_VOCALIS_SPKI_SHA256: ` ${"b".repeat(64)} `,
      SKYPHONE_VOCALIS_BEARER_TOKEN: " token ",
      OVERSEER_CONTROL_URL: "http://127.0.0.1:45555",
      SKYPHONE_VOCALIS_IPV4_CACHE_PATH: "/tmp/vocalis-cache.json",
      SKYPHONE_VOCALIS_SNI: "vocalis.test",
    });
    expect(config).toEqual({
      deviceId: "px8a1",
      pinnedSpkiSha256: "b".repeat(64),
      bearerToken: "token",
      overseerUrl: "http://127.0.0.1:45555",
      ipv4CachePath: "/tmp/vocalis-cache.json",
      sni: "vocalis.test",
      callStatePollMs: 250,
    });
  });

  it("requires SKYPHONE_VOCALIS_DEVICE_ID", () => {
    expect(() => parseBridgeCliEnv({ ...validEnv, SKYPHONE_VOCALIS_DEVICE_ID: "" })).toThrow(
      "SKYPHONE_VOCALIS_DEVICE_ID is required",
    );
    expect(() => parseBridgeCliEnv({ ...validEnv, SKYPHONE_VOCALIS_DEVICE_ID: "   " })).toThrow(
      "SKYPHONE_VOCALIS_DEVICE_ID is required",
    );
  });

  it("requires SKYPHONE_VOCALIS_SPKI_SHA256", () => {
    expect(() => parseBridgeCliEnv({ ...validEnv, SKYPHONE_VOCALIS_SPKI_SHA256: "" })).toThrow(
      "SKYPHONE_VOCALIS_SPKI_SHA256 is required",
    );
  });

  it("requires SKYPHONE_VOCALIS_BEARER_TOKEN", () => {
    expect(() => parseBridgeCliEnv({ ...validEnv, SKYPHONE_VOCALIS_BEARER_TOKEN: "" })).toThrow(
      "SKYPHONE_VOCALIS_BEARER_TOKEN is required",
    );
  });

  it("reports the first missing variable", () => {
    expect(() => parseBridgeCliEnv({})).toThrow("SKYPHONE_VOCALIS_DEVICE_ID is required");
    expect(() => parseBridgeCliEnv({ SKYPHONE_VOCALIS_DEVICE_ID: "px8a1" })).toThrow(
      "SKYPHONE_VOCALIS_SPKI_SHA256 is required",
    );
  });
});
