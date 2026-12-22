import { readFileSync } from "node:fs";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  createHttpOverseerSignalingClient,
  Ipv4EndpointCache,
  PhoneLineBridge,
  pinnedHttpsRequest,
  SpkiPinMismatchError,
  VocalisGatewayClient,
  type VocalisDiscoveryAdapter,
  type WebRtcAudioPeer,
  type WebRtcAudioPeerFactory,
} from "./index.ts";
import { freePort, until } from "@overseer/test-support";
import {
  CAN_RUN_FAKE_GATEWAY,
  findPersistedAudioFiles,
  startFakeGateway,
} from "./fake-gateway-fixture.ts";

describe.skipIf(!CAN_RUN_FAKE_GATEWAY)(
  "PhoneLineBridge end-to-end against real sky-phone fake gateway (-fake -tls -auth)",
  () => {
    let gateway: Awaited<ReturnType<typeof startFakeGateway>>;
    beforeAll(async () => {
      gateway = await startFakeGateway("overseer-skyphone-e2e");
    }, 60_000);
    afterAll(() => gateway?.stop());

    it("enforces TLS 1.3 + SNI vocalis.local + pinned SPKI SHA-256 and fails closed with zero application bytes on mismatch", async () => {
      const statusOk = await pinnedHttpsRequest({
        host: "127.0.0.1",
        port: gateway.port,
        pinnedSpkiSha256: gateway.spkiSha256,
        sni: "vocalis.local",
        bearerToken: gateway.bearerToken,
        method: "GET",
        path: "/api/status",
      });
      expect(statusOk.status).toBe(200);
      const statusJson = JSON.parse(statusOk.body) as {
        device_id?: string;
        spki_fp?: string;
        client_connected?: boolean;
      };
      expect(statusJson.device_id).toBe(gateway.deviceId);
      expect(statusJson.spki_fp).toBe(gateway.spkiSha256);

      // Prove LITERALLY ZERO decrypted application bytes are ever sent on SPKI mismatch using
      // the gateway's exact generated TLS 1.3 cert/key in an intercepting TLS listener.
      let decryptedAppBytesOnMismatch = 0;
      const inspectServer = tls.createServer(
        {
          cert: readFileSync(join(gateway.stateDir, "tls.crt")),
          key: readFileSync(join(gateway.stateDir, "tls.key")),
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
        },
        (sock) => {
          sock.on("data", (chunk: Buffer) => {
            decryptedAppBytesOnMismatch += chunk.length;
          });
        },
      );
      const inspectPort = freePort();
      await new Promise<void>((resolve) => inspectServer.listen(inspectPort, "127.0.0.1", resolve));

      const wrongPin = gateway.spkiSha256.startsWith("0")
        ? `1${gateway.spkiSha256.slice(1)}`
        : `0${gateway.spkiSha256.slice(1)}`;
      const badClient = new VocalisGatewayClient({
        deviceId: gateway.deviceId,
        pinnedSpkiSha256: wrongPin,
        bearerToken: "SHOULD_NEVER_HIT_WIRE_SECRET_TOKEN_".repeat(16),
        autoReconnect: false,
        discovery: {
          async discover(id) {
            return { deviceId: id, ipv4: "127.0.0.1", port: inspectPort };
          },
        },
      });
      const badGatewayClient = new VocalisGatewayClient({
        deviceId: gateway.deviceId,
        pinnedSpkiSha256: wrongPin,
        bearerToken: "SHOULD_NEVER_HIT_WIRE_SECRET_TOKEN_".repeat(16),
        autoReconnect: false,
        discovery: {
          async discover(id) {
            return { deviceId: id, ipv4: "127.0.0.1", port: gateway.port };
          },
        },
      });

      try {
        let caughtInspect: unknown;
        try {
          await badClient.connect();
        } catch (error) {
          caughtInspect = error;
        }
        expect(caughtInspect).toBeInstanceOf(SpkiPinMismatchError);
        expect(badClient.isConnected).toBe(false);
        expect(badClient.health.status).toBe("error");
        await Bun.sleep(50);
        expect(decryptedAppBytesOnMismatch).toBe(0);

        let caughtGateway: unknown;
        try {
          await badGatewayClient.connect();
        } catch (error) {
          caughtGateway = error;
        }
        expect(caughtGateway).toBeInstanceOf(SpkiPinMismatchError);

        const postCheck = await pinnedHttpsRequest({
          host: "127.0.0.1",
          port: gateway.port,
          pinnedSpkiSha256: gateway.spkiSha256,
          sni: "vocalis.local",
          bearerToken: gateway.bearerToken,
          method: "GET",
          path: "/api/status",
        });
        expect((JSON.parse(postCheck.body) as { client_connected: boolean }).client_connected).toBe(
          false,
        );
      } finally {
        badClient.close();
        badGatewayClient.close();
        await new Promise<void>((resolve) => inspectServer.close(() => resolve()));
      }
    });

    it("uses cached IPv4 fast path and transparently falls back to mDNS discovery when cached IP fails", async () => {
      const deadPort = freePort();
      const cache = new Ipv4EndpointCache({
        cacheFilePath: join(gateway.workDir, "ipv4-cache.json"),
        ttlMs: 60_000,
      });
      cache.set({ deviceId: gateway.deviceId, ipv4: "127.0.0.1", port: deadPort });

      let discoverCalls = 0;
      const discovery: VocalisDiscoveryAdapter = {
        async discover(id) {
          discoverCalls += 1;
          return { deviceId: id, ipv4: "127.0.0.1", port: gateway.port };
        },
      };

      const client1 = new VocalisGatewayClient({
        deviceId: gateway.deviceId,
        pinnedSpkiSha256: gateway.spkiSha256,
        bearerToken: gateway.bearerToken,
        discovery,
        cache,
        autoReconnect: false,
      });
      try {
        const hello1 = await client1.connect();
        expect(hello1.rate).toBe(48_000);
        expect(hello1.channels).toBe(1);
        expect(hello1.frame_ms).toBe(20);
        expect(discoverCalls).toBe(1);
        expect(client1.health.usingCachedIp).toBe(false);
        expect(client1.health.resolvedIp).toBe("127.0.0.1");
        expect(client1.health.port).toBe(gateway.port);
      } finally {
        client1.close();
      }

      await Bun.sleep(100);

      const client2 = new VocalisGatewayClient({
        deviceId: gateway.deviceId,
        pinnedSpkiSha256: gateway.spkiSha256,
        bearerToken: gateway.bearerToken,
        discovery,
        cache,
        autoReconnect: false,
      });
      try {
        const hello2 = await client2.connect();
        expect(hello2.rate).toBe(48_000);
        expect(discoverCalls).toBe(1);
        expect(client2.health.usingCachedIp).toBe(true);
      } finally {
        client2.close();
      }

      await Bun.sleep(100);
    });

    it("gates strictly on cellular call state, bridges 48kHz audio <-> WebRTC createCall with recordCalls=false, and writes zero audio files to disk", async () => {
      const createCallLog: Array<Record<string, unknown>> = [];
      const endCallLog: Array<Record<string, unknown>> = [];

      const overseerStub = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/v1/openai/calls" && request.method === "POST") {
            const body = (await request.json()) as Record<string, unknown>;
            createCallLog.push(body);
            return Response.json({
              answerSdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=overseer-answer\r\nt=0 0\r\n",
            });
          }
          if (url.pathname === "/v1/openai/calls" && request.method === "DELETE") {
            const body = (await request.json()) as Record<string, unknown>;
            endCallLog.push(body);
            return Response.json({ closed: true });
          }
          return new Response("Not found", { status: 404 });
        },
      });

      const baseUrl = `http://127.0.0.1:${overseerStub.port}`;
      const sessionId = "phone-e2e-session-1";
      const connectionEpoch = 1;

      const callerAudioChunks: Uint8Array[] = [];
      let emitModelAudio: ((pcm16LeBytes: Uint8Array) => void) | null = null;
      let peerClosed = false;

      const peerFactory: WebRtcAudioPeerFactory = {
        createPeer() {
          const peer: WebRtcAudioPeer = {
            sampleRate: 24_000,
            async createOffer() {
              return "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=phone-bridge-offer\r\nt=0 0\r\n";
            },
            async applyAnswer(answerSdp) {
              expect(answerSdp).toContain("overseer-answer");
            },
            pushCallerAudio(pcm16LeBytes) {
              callerAudioChunks.push(pcm16LeBytes);
            },
            onModelAudio(listener) {
              emitModelAudio = listener;
              return () => {
                emitModelAudio = null;
              };
            },
            close() {
              peerClosed = true;
            },
          };
          return peer;
        },
      };

      const bridge = new PhoneLineBridge({
        vocalis: {
          deviceId: gateway.deviceId,
          pinnedSpkiSha256: gateway.spkiSha256,
          bearerToken: gateway.bearerToken,
          autoReconnect: false,
          discovery: {
            async discover(id) {
              return { deviceId: id, ipv4: "127.0.0.1", port: gateway.port };
            },
          },
        },
        signaling: createHttpOverseerSignalingClient({ baseUrl }),
        peerFactory,
        allocateSession: () => ({ sessionId, connectionEpoch }),
      });

      try {
        await bridge.start();

        // 1. CRITICAL INVARIANT (#19/#20): -fake gateway immediately streams USB active 440 Hz PCM16.
        // While cellular state is "idle", bridge MUST start ZERO Overseer calls!
        await until(() => bridge.gateway.health.captureFramesReceived >= 5, "captured audio", {
          timeoutMs: 10_000,
        });
        expect(bridge.gateway.health.usbAudioState).toBe("active");
        expect(bridge.currentCellularState).toBe("idle");
        expect(bridge.currentCall).toBeNull();
        expect(createCallLog.length).toBe(0);
        expect(callerAudioChunks.length).toBe(0);

        // 2. Cellular "ringing" prewarms local peer only; MUST NOT call POST /v1/openai/calls or send audio until "active".
        await bridge.handleCellularCallState({
          state: "ringing",
          callId: "call-e2e-1",
          callerNumber: "+34600111222",
          direction: "inbound",
        });
        expect(createCallLog.length).toBe(0);
        expect(bridge.currentCall).toBeNull();
        expect(bridge.mediaGate.mediaGateOpen).toBe(false);
        expect(callerAudioChunks.length).toBe(0);

        // 3. Cellular "active" promotes the prewarmed peer with strict phone_call + recordCalls=false.
        await bridge.handleCellularCallState({
          state: "active",
          callId: "call-e2e-1",
          callerNumber: "+34600111222",
          direction: "inbound",
        });
        expect(createCallLog.length).toBe(1);
        expect(createCallLog[0]).toMatchObject({
          sessionId,
          connectionEpoch,
          sessionChannel: "phone_call",
          callerNumber: "+34600111222",
          callDirection: "inbound",
          recordCalls: false,
        });

        // 4. Verify real 440 Hz 48 kHz capture frames from Go fake gateway arrive resampled at 24 kHz!
        await until(() => callerAudioChunks.length >= 5, "caller audio", {
          timeoutMs: 10_000,
        });
        const totalCallerBytes = callerAudioChunks.reduce((acc, c) => acc + c.byteLength, 0);
        expect(totalCallerBytes).toBeGreaterThanOrEqual(5 * 900);
        const sampleChunk = callerAudioChunks[1]!;
        const view = new DataView(
          sampleChunk.buffer,
          sampleChunk.byteOffset,
          sampleChunk.byteLength,
        );
        let maxAbs = 0;
        for (let i = 0; i + 1 < sampleChunk.byteLength; i += 2) {
          maxAbs = Math.max(maxAbs, Math.abs(view.getInt16(i, true)));
        }
        expect(maxAbs).toBeGreaterThan(500);

        // 5. Send synthetic 24 kHz model PCM16 back -> bridge resamples 24k -> 48k, frames 1920 B,
        // and transmits over TLS 1.3 WSS to the Go fake gateway!
        expect(emitModelAudio).not.toBeNull();
        const modelTone24k = new Int16Array(480);
        for (let i = 0; i < modelTone24k.length; i += 1) {
          modelTone24k[i] = Math.round(Math.sin((2 * Math.PI * 880 * i) / 24_000) * 12_000);
        }
        const modelBytes = new Uint8Array(
          modelTone24k.buffer,
          modelTone24k.byteOffset,
          modelTone24k.byteLength,
        );
        for (let f = 0; f < 6; f += 1) {
          emitModelAudio!(modelBytes);
        }
        expect(bridge.currentCall?.modelFramesForwarded).toBeGreaterThanOrEqual(4);
        expect(bridge.gateway.health.playbackFramesSent).toBeGreaterThanOrEqual(4);

        const gwStatusResp = await pinnedHttpsRequest({
          host: "127.0.0.1",
          port: gateway.port,
          pinnedSpkiSha256: gateway.spkiSha256,
          sni: "vocalis.local",
          bearerToken: gateway.bearerToken,
          method: "GET",
          path: "/api/status",
        });
        expect(gwStatusResp.status).toBe(200);
        expect(
          (JSON.parse(gwStatusResp.body) as { client_connected: boolean }).client_connected,
        ).toBe(true);

        // 6. Cellular ended tears down the bridge peer and calls DELETE /v1/openai/calls cleanly.
        await bridge.handleCellularCallState({ state: "ended", callId: "call-e2e-1" });
        expect(peerClosed).toBe(true);
        expect(bridge.currentCall).toBeNull();
        expect(endCallLog).toEqual([{ sessionId, connectionEpoch }]);

        // 7. STRICT ZERO-AUDIO RETENTION AUDIT: zero audio files anywhere on disk!
        expect(findPersistedAudioFiles(gateway.workDir)).toEqual([]);
      } finally {
        await bridge.stop();
        overseerStub.stop(true);
      }
    }, 30_000);
  },
);
