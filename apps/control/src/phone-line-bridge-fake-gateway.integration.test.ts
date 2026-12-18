import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import {
  createHttpOverseerSignalingClient,
  PhoneLineBridge,
  pinnedHttpsRequest,
  type WebRtcAudioPeer,
  type WebRtcAudioPeerFactory,
} from "@overseer/phone-line-bridge";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

const SKY_PHONE_REPO = process.env.SKY_PHONE_REPO_DIR || "/Users/rclair/projects/sky-phone";
const HAS_SKY_PHONE_REPO = existsSync(join(SKY_PHONE_REPO, "cmd", "gateway", "main.go"));
const CAN_RUN_FAKE_GATEWAY_E2E = HAS_SKY_PHONE_REPO && Bun.which("go") !== null;

async function getFreeTcpPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate free TCP port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor<T>(
  check: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function runCommandCapture(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ stdout, stderr, code: code ?? -1 }));
  });
}

const AUDIO_FILE_EXTENSIONS = new Set([
  ".wav",
  ".pcm",
  ".m4a",
  ".mp3",
  ".ogg",
  ".opus",
  ".aac",
  ".flac",
]);

function findPersistedAudioFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    try {
      const st = lstatSync(full);
      if (st.isDirectory()) results.push(...findPersistedAudioFiles(full));
      else {
        const lower = full.toLowerCase();
        for (const ext of AUDIO_FILE_EXTENSIONS) {
          if (lower.endsWith(ext)) results.push(full);
        }
      }
    } catch {
      // Ignore transient files removed concurrently.
    }
  }
  return results;
}

describe.skipIf(!CAN_RUN_FAKE_GATEWAY_E2E)(
  "Overseer runtime + PhoneLineBridge end-to-end against real sky-phone fake gateway",
  () => {
    let workDir: string;
    let stateDir: string;
    let adminSock: string;
    let gatewayPort: number;
    let gatewayProc: ReturnType<typeof spawn> | null = null;
    let deviceId = "";
    let spkiSha256 = "";
    let bearerToken = "";
    let gatewayLogs = "";

    beforeAll(async () => {
      workDir = mkdtempSync(join(tmpdir(), "overseer-control-skyphone-e2e-"));
      stateDir = join(workDir, "state");
      adminSock = join(workDir, "admin.sock");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      gatewayPort = await getFreeTcpPort();

      const proc = spawn(
        "go",
        [
          "run",
          "./cmd/gateway",
          "serve",
          "-addr",
          `127.0.0.1:${gatewayPort}`,
          "-fake",
          "-tls",
          "-auth",
          "-state-dir",
          stateDir,
          "-admin-sock",
          adminSock,
          "-mdns=false",
        ],
        { cwd: SKY_PHONE_REPO, stdio: ["ignore", "pipe", "pipe"] },
      );
      gatewayProc = proc;
      proc.stdout?.on("data", (chunk: Buffer) => {
        gatewayLogs += chunk.toString("utf8");
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        gatewayLogs += chunk.toString("utf8");
      });

      const identityMatch = await waitFor(() => {
        if (!existsSync(adminSock)) return false;
        const m =
          /Device identity loaded: device_id=([a-zA-Z0-9_-]+) spki_sha256=([0-9a-f]{64})/.exec(
            gatewayLogs,
          );
        return m ? { deviceId: m[1]!, spkiSha256: m[2]! } : false;
      }, 30_000);
      deviceId = identityMatch.deviceId;
      spkiSha256 = identityMatch.spkiSha256;

      const pairOut = await runCommandCapture(
        "go",
        ["run", "./cmd/gateway", "pair", "-role", "audio", "-admin-sock", adminSock],
        SKY_PHONE_REPO,
      );
      if (pairOut.code !== 0) {
        throw new Error(`gateway pair failed (${pairOut.code}): ${pairOut.stderr}`);
      }
      const codeMatch = /Pairing Code:\s*(\d{6})/.exec(pairOut.stdout);
      if (!codeMatch?.[1]) {
        throw new Error(`Could not parse Pairing Code: ${pairOut.stdout}`);
      }

      const redeem = await pinnedHttpsRequest({
        host: "127.0.0.1",
        port: gatewayPort,
        pinnedSpkiSha256: spkiSha256,
        sni: "vocalis.local",
        method: "POST",
        path: "/api/pair/redeem",
        body: JSON.stringify({ code: codeMatch[1], name: "overseer-control-e2e" }),
      });
      if (redeem.status !== 200) {
        throw new Error(`POST /api/pair/redeem failed (${redeem.status}): ${redeem.body}`);
      }
      bearerToken = (JSON.parse(redeem.body) as { token: string }).token;
    }, 60_000);

    afterAll(async () => {
      if (gatewayProc && !gatewayProc.killed) {
        gatewayProc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3_000);
          gatewayProc?.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      if (workDir) {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("bridges live cellular call with overseerd PhoneTrustGate, whisper-steer, one-tap hangup, and zero audio on disk", async () => {
      const recordingsDir = join(workDir, "recordings");
      mkdirSync(recordingsDir, { recursive: true });
      const ledger = new Ledger(join(workDir, "ledger.sqlite"));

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
      const sessionAck = await waitFor(
        () => controlMessages.find((m) => m.type === "session" && m.sessionId === sessionId),
        5_000,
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
          deviceId,
          pinnedSpkiSha256: spkiSha256,
          bearerToken,
          autoReconnect: false,
          discovery: {
            async discover(id) {
              return { deviceId: id, ipv4: "127.0.0.1", port: gatewayPort };
            },
          },
        },
        signaling: createHttpOverseerSignalingClient({ baseUrl }),
        peerFactory,
        allocateSession: () => ({ sessionId, connectionEpoch }),
      });

      try {
        await bridge.start();
        await waitFor(() => bridge.gateway.health.captureFramesReceived >= 5, 10_000);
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
        await waitFor(() => callerChunks.length >= 4, 10_000);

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
        expect(findPersistedAudioFiles(workDir)).toEqual([]);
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
