import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import {
  createHttpOverseerSignalingClient,
  PhoneLineBridge,
  type WebRtcAudioPeer,
  type WebRtcAudioPeerFactory,
} from "@overseer/phone-line-bridge";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { until } from "@overseer/test-support";
import {
  CAN_RUN_FAKE_GATEWAY,
  findPersistedAudioFiles,
  startFakeGateway,
} from "@overseer/phone-line-bridge/testing";

describe.skipIf(!CAN_RUN_FAKE_GATEWAY)(
  "Overseer runtime + PhoneLineBridge end-to-end against real sky-phone fake gateway",
  () => {
    let gateway: Awaited<ReturnType<typeof startFakeGateway>>;
    beforeAll(async () => {
      gateway = await startFakeGateway("overseer-control-skyphone-e2e");
    }, 60_000);
    afterAll(() => gateway?.stop());

    it("bridges live cellular call with overseerd PhoneTrustGate, whisper-steer, one-tap hangup, and zero audio on disk", async () => {
      const recordingsDir = join(gateway.workDir, "recordings");
      mkdirSync(recordingsDir, { recursive: true });
      const ledger = new Ledger(join(gateway.workDir, "ledger.sqlite"));

      const createCallLog: Array<{
        voiceSessionId: string;
        sessionChannel?: string;
        recordCalls?: boolean;
      }> = [];
      const whispersReceived: Array<{ voiceSessionId: string; instruction: string }> = [];
      const endCallLog: Array<{ sessionId: string; reason: string }> = [];
      const closedCalls: string[] = [];

      const stubOperator: OperatorContract = {
        target: {
          projectId: "p-e2e",
          threadId: "t-e2e",
          model: { instanceId: "opencode", model: "test", options: [] },
        },
        async dispatch() {
          return { accepted: true, status: "running" } as never;
        },
        async reconcile() {
          return undefined;
        },
        async events() {
          return {
            async *[Symbol.asyncIterator]() {},
          };
        },
      };
      const stubOperators: OperatorManagerContract = {
        async create() {
          return stubOperator;
        },
        async bind() {
          return stubOperator;
        },
        async deleteTarget() {
          return { deleted: true } as never;
        },
        async discard() {},
        settleWhenIdle() {},
        async catalog() {
          return { providers: [] };
        },
      };

      const runtime = await createOperatorRuntime({
        ledger,
        port: 0,
        authenticate: () => ({ kind: "admin", ownedDesktop: true }),
        operators: stubOperators,
        phoneCallControl: {
          async endCall(input) {
            endCallLog.push(input);
          },
          async sendDtmf() {},
        },
        openAiRealtime: {
          async createCall(input) {
            createCallLog.push({
              voiceSessionId: input.voiceSessionId,
              sessionChannel: input.sessionChannel,
              recordCalls: input.recordCalls,
            });
            return {
              providerSessionId: `prov-${crypto.randomUUID()}`,
              answerSdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=overseer-answer\r\nt=0 0\r\n",
            };
          },
          async waitUntilConnected() {},
          async sendFunctionOutput() {},
          deliverPhoneWhisper(input) {
            whispersReceived.push({
              voiceSessionId: input.voiceSessionId,
              instruction: input.instruction,
            });
            return true;
          },
          closeCall(voiceSessionId) {
            closedCalls.push(voiceSessionId);
          },
          closeAll() {},
        },
      });

      const baseUrl = `http://127.0.0.1:${runtime.port!}`;
      const sessionId = "phone-runtime-e2e-1";
      const controlWs = new WebSocket(`ws://127.0.0.1:${runtime.port!}/v1/control`);
      const controlMessages: Array<Record<string, unknown>> = [];
      controlWs.addEventListener("message", (event) => {
        controlMessages.push(JSON.parse(String(event.data)) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        controlWs.addEventListener("open", () => resolve(), { once: true });
        controlWs.addEventListener("error", () => reject(new Error("control WS error")), {
          once: true,
        });
      });
      controlWs.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
          sessionChannel: "phone_call",
          callerNumber: "+34600111222",
          callDirection: "inbound",
        }),
      );
      const sessionAck = await until(
        () => controlMessages.find((m) => m.type === "session" && m.sessionId === sessionId),
        "the session to start",
        { timeoutMs: 5_000 },
      );
      const connectionEpoch = Number(sessionAck.connectionEpoch);

      const callerChunks: Uint8Array[] = [];
      const peerFactory: WebRtcAudioPeerFactory = {
        createPeer() {
          const peer: WebRtcAudioPeer = {
            sampleRate: 24_000,
            async createOffer() {
              return "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=phone-bridge-offer\r\nt=0 0\r\n";
            },
            async applyAnswer() {},
            pushCallerAudio(chunk) {
              callerChunks.push(chunk);
            },
            onModelAudio() {
              return () => {};
            },
            close() {},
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
        await until(() => bridge.gateway.health.captureFramesReceived >= 5, "captured audio", {
          timeoutMs: 10_000,
        });
        expect(createCallLog.length).toBe(0);

        await bridge.handleCellularCallState({
          state: "active",
          callId: "call-runtime-1",
          callerNumber: "+34600111222",
          direction: "inbound",
        });
        expect(createCallLog).toEqual([
          { voiceSessionId: sessionId, sessionChannel: "phone_call", recordCalls: false },
        ]);
        await until(() => callerChunks.length >= 4, "caller audio", { timeoutMs: 10_000 });

        const activeSnap = (await (await fetch(`${baseUrl}/v1/phone-line/active-call`)).json()) as {
          active: boolean;
          sessionId: string;
          callerNumber: string | null;
          callDirection: string | null;
          authState: string | null;
          recordCalls: boolean;
        };
        expect(activeSnap.active).toBe(true);
        expect(activeSnap.sessionId).toBe(sessionId);
        expect(activeSnap.callerNumber).toBe("+34600111222");
        expect(activeSnap.callDirection).toBe("inbound");
        expect(activeSnap.authState).toBe("external_public");
        expect(activeSnap.recordCalls).toBe(false);

        const whisperResp = await fetch(`${baseUrl}/v1/phone-line/active-call/whisper`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instruction: "Politely take a message for Bex" }),
        });
        expect(whisperResp.status).toBe(200);
        expect(await whisperResp.json()).toEqual({ ok: true, sessionId, delivered: true });
        expect(whispersReceived).toEqual([
          { voiceSessionId: sessionId, instruction: "Politely take a message for Bex" },
        ]);

        const hangupResp = await fetch(`${baseUrl}/v1/phone-line/active-call/hangup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Owner tapped Hang Up" }),
        });
        expect(hangupResp.status).toBe(200);
        expect(await hangupResp.json()).toEqual({ ok: true, sessionId, ended: true });
        expect(endCallLog).toEqual([{ sessionId, reason: "Owner tapped Hang Up" }]);
        expect(closedCalls).toContain(sessionId);

        await bridge.handleCellularCallState({ state: "ended", callId: "call-runtime-1" });
        expect(findPersistedAudioFiles(gateway.workDir)).toEqual([]);
        expect(findPersistedAudioFiles(recordingsDir)).toEqual([]);
      } finally {
        await bridge.stop();
        controlWs.close();
        await runtime.close();
        ledger.close();
      }
    }, 30_000);
  },
);
