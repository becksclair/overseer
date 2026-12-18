import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls, { type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "bun:test";
import {
  computeSpkiSha256FromCertDer,
  createStandalonePhoneLineBridge,
  parseBridgeCliEnv,
  runPhoneLineBridgeCli,
  VOCALIS_FRAME_BYTES,
  type WebRtcAudioPeer,
  type WebRtcAudioPeerFactory,
} from "./index.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeUnmaskedServerFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
    Buffer.from(payload).copy(out, 2);
  } else if (len <= 65535) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
    Buffer.from(payload).copy(out, 4);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    Buffer.from(payload).copy(out, 10);
  }
  return out;
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function makeSelfSignedCert(): {
  certPem: Buffer;
  keyPem: Buffer;
  spkiHex: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "overseer-cli-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath]);
  execFileSync("openssl", [
    "req",
    "-new",
    "-x509",
    "-key",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=vocalis.local",
  ]);
  const certPem = readFileSync(certPath);
  const keyPem = readFileSync(keyPath);
  const der = new crypto.X509Certificate(certPem).raw;
  const spkiHex = computeSpkiSha256FromCertDer(der).toString("hex");
  return {
    certPem,
    keyPem,
    spkiHex,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("parseBridgeCliEnv", () => {
  const validPin = "a".repeat(64);

  it("parses env variables and CLI flags cleanly", () => {
    const cfg = parseBridgeCliEnv(
      {
        SKYPHONE_VOCALIS_DEVICE_ID: "vocalis-1",
        SKYPHONE_VOCALIS_SPKI_SHA256: validPin,
        SKYPHONE_VOCALIS_BEARER_TOKEN: "tok-vocalis",
        OVERSEER_CONTROL_URL: "http://127.0.0.1:4444/",
        SKYPHONE_CALL_STATE_POLL_MS: "150",
      },
      ["--overseer-token", "tok-overseer", "--webrtc-adapter=./adapter.ts"],
    );
    expect(cfg).toEqual({
      deviceId: "vocalis-1",
      pinnedSpkiSha256: validPin,
      bearerToken: "tok-vocalis",
      overseerUrl: "http://127.0.0.1:4444",
      overseerToken: "tok-overseer",
      sni: "vocalis.local",
      callStatePollMs: 150,
      webrtcAdapterModule: "./adapter.ts",
    });
  });

  it("rejects invalid URLs, poll intervals, and tokens with CRLF", () => {
    expect(() =>
      parseBridgeCliEnv({
        SKYPHONE_VOCALIS_DEVICE_ID: "v1",
        SKYPHONE_VOCALIS_SPKI_SHA256: validPin,
        SKYPHONE_VOCALIS_BEARER_TOKEN: "tok",
        OVERSEER_CONTROL_URL: "ftp://127.0.0.1:43123",
      }),
    ).toThrow(/http: or https:/);

    expect(() =>
      parseBridgeCliEnv({
        SKYPHONE_VOCALIS_DEVICE_ID: "v1",
        SKYPHONE_VOCALIS_SPKI_SHA256: validPin,
        SKYPHONE_VOCALIS_BEARER_TOKEN: "tok\r\nX-Injected: 1",
      }),
    ).toThrow(/Invalid bearer token/);

    expect(() =>
      parseBridgeCliEnv({
        SKYPHONE_VOCALIS_DEVICE_ID: "v1",
        SKYPHONE_VOCALIS_SPKI_SHA256: validPin,
        SKYPHONE_VOCALIS_BEARER_TOKEN: "tok",
        SKYPHONE_CALL_STATE_POLL_MS: "10",
      }),
    ).toThrow(/between 50 and 10000/);
  });
});

describe("runPhoneLineBridgeCli", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  it("refuses to start without a WebRTC peer factory instead of silently dropping audio", async () => {
    const config = parseBridgeCliEnv({
      SKYPHONE_VOCALIS_DEVICE_ID: "v1",
      SKYPHONE_VOCALIS_SPKI_SHA256: "b".repeat(64),
      SKYPHONE_VOCALIS_BEARER_TOKEN: "tok-1",
    });
    await expect(createStandalonePhoneLineBridge({ config })).rejects.toThrow(
      /WebRTC audio peer adapter is required/,
    );
  });

  it("wires Vocalis + Overseer cellular call-state polling + createCall signaling and shuts down cleanly on abort", async () => {
    const cert = makeSelfSignedCert();
    cleanups.push(cert.cleanup);

    let gatewaySocket: TLSSocket | null = null;
    const vocalisServer = tls.createServer(
      { cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" },
      (sock) => {
        let head = Buffer.alloc(0);
        let upgraded = false;
        sock.on("data", (chunk: Buffer) => {
          if (upgraded) return;
          head = Buffer.concat([head, chunk]);
          const idx = head.indexOf("\r\n\r\n");
          if (idx === -1) return;
          const headers = head.subarray(0, idx).toString("utf8");
          const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(headers);
          const accept = crypto
            .createHash("sha1")
            .update(`${keyMatch?.[1]?.trim() ?? ""}${WS_GUID}`)
            .digest("base64");
          upgraded = true;
          gatewaySocket = sock;
          sock.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          );
          sock.write(
            encodeUnmaskedServerFrame(
              0x1,
              Buffer.from(
                JSON.stringify({
                  type: "hello",
                  format: "pcm16le",
                  rate: 48_000,
                  channels: 1,
                  frame_ms: 20,
                  state: "active",
                }),
              ),
            ),
          );
        });
      },
    );

    await new Promise<void>((resolve) => vocalisServer.listen(0, "127.0.0.1", resolve));
    const vocalisAddr = vocalisServer.address();
    if (!vocalisAddr || typeof vocalisAddr === "string") throw new Error("No Vocalis port");
    const vocalisPort = vocalisAddr.port;
    cleanups.push(() => new Promise<void>((resolve) => vocalisServer.close(() => resolve())));

    let callStateSnapshot: Record<string, unknown> = {
      connected: true,
      deviceId: "redmi-1",
      callState: {
        state: "idle",
        callId: null,
        callerNumber: null,
        direction: null,
        hasDialerRole: true,
        usbHeadsetConnected: true,
        sequence: 1,
        timestamp: "2026-12-18T08:00:00.000Z",
      },
      updatedAt: "2026-12-18T08:00:00.000Z",
    };
    let pollCount = 0;
    const pollAuthHeaders: Array<string | null> = [];
    const createCallBodies: Array<Record<string, unknown>> = [];
    const endCallBodies: Array<Record<string, unknown>> = [];

    const overseerServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/v1/phone-line/call-state" && request.method === "GET") {
          pollCount += 1;
          pollAuthHeaders.push(request.headers.get("authorization"));
          return Response.json(callStateSnapshot);
        }
        if (url.pathname === "/v1/openai/calls" && request.method === "POST") {
          createCallBodies.push((await request.json()) as Record<string, unknown>);
          return Response.json({
            answerSdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=answer\r\nt=0 0\r\n",
          });
        }
        if (url.pathname === "/v1/openai/calls" && request.method === "DELETE") {
          endCallBodies.push((await request.json()) as Record<string, unknown>);
          return Response.json({ closed: true });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    cleanups.push(() => overseerServer.stop(true));

    const forwardedCallerFrames: Uint8Array[] = [];
    let peerClosed = false;
    const peerFactory: WebRtcAudioPeerFactory = {
      createPeer(): WebRtcAudioPeer {
        return {
          sampleRate: 48_000,
          async createOffer() {
            return "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=offer\r\nt=0 0\r\n";
          },
          async applyAnswer() {},
          pushCallerAudio(bytes) {
            forwardedCallerFrames.push(bytes);
          },
          onModelAudio() {
            return () => {};
          },
          close() {
            peerClosed = true;
          },
        };
      },
    };

    const abortController = new AbortController();
    const runner = await runPhoneLineBridgeCli({
      env: {
        SKYPHONE_VOCALIS_DEVICE_ID: "vocalis-cli-1",
        SKYPHONE_VOCALIS_SPKI_SHA256: cert.spkiHex,
        SKYPHONE_VOCALIS_BEARER_TOKEN: "tok-vocalis",
        OVERSEER_CONTROL_URL: `http://127.0.0.1:${overseerServer.port}`,
        SKYPHONE_CALL_STATE_POLL_MS: "50",
      },
      argv: ["--overseer-token", "tok-overseer-admin"],
      signal: abortController.signal,
      discovery: {
        async discover(deviceId) {
          return { deviceId, ipv4: "127.0.0.1", port: vocalisPort };
        },
      },
      peerFactory,
      allocateSession: () => ({ sessionId: "cli-sess-1", connectionEpoch: 7 }),
      log: () => {},
      logError: () => {},
    });
    cleanups.push(() => runner.stop());

    // 1. Vocalis USB is active + streaming frames, but cellular state is "idle" -> ZERO Overseer calls!
    await waitFor(() => pollCount >= 1 && gatewaySocket !== null);
    expect(pollAuthHeaders[0]).toBe("Bearer tok-overseer-admin");
    const audioFrame = new Uint8Array(VOCALIS_FRAME_BYTES);
    audioFrame.fill(7);
    for (let i = 0; i < 4; i += 1) {
      gatewaySocket!.write(encodeUnmaskedServerFrame(0x2, audioFrame));
    }
    await waitFor(() => runner.bridge.gateway.health.captureFramesReceived >= 4);
    expect(createCallBodies.length).toBe(0);
    expect(forwardedCallerFrames.length).toBe(0);

    // 2. Cellular transitions to "active" -> runner starts bridged call against overseerUrl!
    callStateSnapshot = {
      connected: true,
      deviceId: "redmi-1",
      callState: {
        state: "active",
        callId: "call-cli-1",
        callerNumber: "+34600111222",
        direction: "inbound",
        hasDialerRole: true,
        usbHeadsetConnected: true,
        sequence: 2,
        timestamp: "2026-12-18T08:00:05.000Z",
      },
      updatedAt: "2026-12-18T08:00:05.000Z",
    };
    await waitFor(() => createCallBodies.length === 1);
    expect(createCallBodies[0]).toMatchObject({
      sessionId: "cli-sess-1",
      connectionEpoch: 7,
      sessionChannel: "phone_call",
      callerNumber: "+34600111222",
      callDirection: "inbound",
      recordCalls: false,
    });

    // Audio frames now forward into the WebRTC peer.
    gatewaySocket!.write(encodeUnmaskedServerFrame(0x2, audioFrame));
    await waitFor(() => forwardedCallerFrames.length >= 1);

    // 3. Abort cleanly shuts down both the call-state subscriber and PhoneLineBridge!
    abortController.abort();
    await waitFor(() => peerClosed && endCallBodies.length === 1);
    expect(endCallBodies[0]).toEqual({ sessionId: "cli-sess-1", connectionEpoch: 7 });
    expect(runner.bridge.gateway.isConnected).toBe(false);

    const pollsAfterStop = pollCount;
    await Bun.sleep(130);
    expect(pollCount).toBe(pollsAfterStop);
  });
});
