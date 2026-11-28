import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { androidEnrollmentQrSchema, geminiEnabled } from "@overseer/protocol";
import {
  createAnswerPicker,
  createBackgroundJudge,
  createNarrationJudge,
  createRegisterJudge,
  createReplyJudge,
  createWatchTriage,
  OpenAiLiveGateway,
} from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import type { AuthPrincipal } from "./service.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { createVisionLane } from "./vision-lane.ts";
import { createGeminiEphemeralTokenIssuer } from "./gemini-ephemeral-token.ts";
import { controlListener } from "./daemon-config.ts";
import { overseerProjectDirectory } from "./project-directory.ts";
import { createT3OperatorManager } from "./t3-operator-manager.ts";
import { phoneOperatorAccess } from "./phone-access.ts";
import { fcmHandoffPush } from "./handoff-push.ts";
import { resolveControlToken } from "./control-token.ts";
import { T3CredentialError, T3McpError } from "@overseer/t3-operator";
import projectPackage from "../../../package.json";
import {
  canonicalEnrollmentOrigin,
  detectEnrollmentOrigin,
  enrollmentTicketRequest,
  generatedEnrollmentLabel,
  parseEnrollmentQrArgs,
  renderEnrollmentQr,
} from "./enrollment-qr.ts";

/** A startup problem the operator can fix; reported as one plain line instead of a stack trace. */
class StartupError extends Error {}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new StartupError(`${name} is required. Set it in the environment and restart.`);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bearerMatches(request: Request, expected: string): boolean {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const actualBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export async function main(): Promise<void> {
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    console.log(`overseerd ${projectPackage.version}`);
    return;
  }
  const enrollmentQr = parseEnrollmentQrArgs(process.argv.slice(2));
  const directory = await overseerProjectDirectory(process.env);
  const operators = await createT3OperatorManager({
    credentialPath: process.env.OVERSEER_T3_CREDENTIAL,
    origin: process.env.OVERSEER_T3_ORIGIN,
    projectId: process.env.OVERSEER_T3_PROJECT_ID,
    workspaceRoot: process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator"),
    onError: (error) =>
      console.error("T3 operator background operation failed", errorMessage(error)),
  });
  const ledgerPath = process.env.OVERSEER_DATABASE ?? `${directory}/.overseer/overseer.sqlite`;
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const ledger = new Ledger(ledgerPath);
  // The gateway and the runtime need each other; the runtime is bound once it exists.
  let voice:
    | Pick<
        Awaited<ReturnType<typeof createOperatorRuntime>>,
        | "handleOpenAiFunctionCall"
        | "handleVisualQuestion"
        | "hasDesktopSnapshotCapability"
        | "activeTaskInstruction"
        | "recordVoiceTurn"
      >
    | undefined;
  const recordingsDirectory = process.env.OVERSEER_RECORD_CALLS_DIR;
  const openAiApiKey = required("OPENAI_API_KEY");
  const decisions = {
    apiKey: openAiApiKey,
    onError: (error: unknown) => console.error("Decisions request failed", errorMessage(error)),
  };
  const openAiRealtime = new OpenAiLiveGateway({
    apiKey: openAiApiKey,
    async onFunctionCall(call) {
      if (!voice) throw new Error("Operator runtime is not ready");
      await voice.handleOpenAiFunctionCall(call);
    },
    async onVisualQuestion(question) {
      if (!voice) return;
      await voice.handleVisualQuestion(question);
    },
    snapshotConnectionEpoch: (voiceSessionId) =>
      ledger.currentSessionConnection(voiceSessionId)?.connectionEpoch,
    canInspectScreen: (voiceSessionId) =>
      voice?.hasDesktopSnapshotCapability(voiceSessionId) ?? false,
    activeTask: (voiceSessionId) => voice?.activeTaskInstruction(voiceSessionId),
    // On unless OVERSEER_REGISTER_ROUTING=0: matches her tone to what the other person is doing.
    ...(process.env.OVERSEER_REGISTER_ROUTING === "0"
      ? {}
      : { judgeRegister: createRegisterJudge(decisions) }),
    // On unless OVERSEER_BACKGROUND_CHECKS=0: quietly looks into what she mentions.
    ...(process.env.OVERSEER_BACKGROUND_CHECKS === "0"
      ? {}
      : { judgeBackground: createBackgroundJudge(decisions) }),
    onRegister: ({ userTurn, register, confidence, latencyMs, switched }) =>
      console.log(
        `Register after user turn ${userTurn}: ${register} (${confidence.toFixed(2)}, ${latencyMs} ms)${switched ? ", switched" : ""}`,
      ),
    // Experimental: how she hears that work is still running (commentary, thinking or off).
    ...(process.env.OVERSEER_WORKING_NUDGES === "thinking" ||
    process.env.OVERSEER_WORKING_NUDGES === "off"
      ? { workingNudges: process.env.OVERSEER_WORKING_NUDGES }
      : {}),
    onUsage: ({ seconds, contextRatio }) =>
      console.log(
        `Live usage: ${seconds ?? "?"} s, context ${contextRatio === undefined ? "unknown" : `${(contextRatio * 100).toFixed(1)}%`}`,
      ),
    onContextCompacted: ({ before, after }) =>
      console.log(
        `Live context compacted: ${(before * 100).toFixed(1)}% -> ${(after * 100).toFixed(1)}%; work and recent results restated`,
      ),
    onTurn(turn) {
      try {
        voice?.recordVoiceTurn(turn);
      } catch (error) {
        console.error("Voice turn could not be recorded", errorMessage(error));
      }
    },
    // Opt-in, for tests and demos: OpenAI stores a recorded call for 30 days.
    recordCalls: recordingsDirectory !== undefined,
    onRecording({ voiceSessionId, wav }) {
      const path = join(recordingsDirectory!, `${voiceSessionId}-${Date.now()}.wav`);
      void mkdir(recordingsDirectory!, { recursive: true, mode: 0o700 })
        .then(() => writeFile(path, wav, { mode: 0o600 }))
        .then(() => console.log(`Call recording saved to ${path}`))
        .catch((error: unknown) =>
          console.error("Call recording could not be saved", errorMessage(error)),
        );
    },
    onError: (error) => console.error("OpenAI Live call operation failed", errorMessage(error)),
  });
  // Gemini is switched off unless OVERSEER_ENABLE_GEMINI=1; off, no token issuer is created.
  const gemini = geminiEnabled(process.env);
  const createGeminiEphemeralToken =
    gemini && process.env.GEMINI_API_KEY
      ? createGeminiEphemeralTokenIssuer({ apiKey: process.env.GEMINI_API_KEY })
      : undefined;
  const { hostname, port } = controlListener(process.env);
  const { token, publish: publishControlToken } = await resolveControlToken({
    environmentToken: process.env.OVERSEER_CONTROL_TOKEN,
    port,
  });
  const phoneAccess = await phoneOperatorAccess(port);
  let cachedEnrollmentOrigin: string | undefined;
  const resolveEnrollmentOrigin = async () => {
    if (cachedEnrollmentOrigin) return cachedEnrollmentOrigin;
    const origin = process.env.OVERSEER_PUBLIC_ORIGIN
      ? canonicalEnrollmentOrigin(process.env.OVERSEER_PUBLIC_ORIGIN)
      : await detectEnrollmentOrigin(hostname, port);
    cachedEnrollmentOrigin = origin;
    return origin;
  };
  const issueEnrollmentQr = async (displayName = generatedEnrollmentLabel()) => {
    const issued = ledger.createAndroidEnrollmentTicket(
      enrollmentTicketRequest(await resolveEnrollmentOrigin(), displayName),
    );
    return { qr: androidEnrollmentQrSchema.parse(JSON.parse(issued.payload)) };
  };
  const visionLane = createVisionLane({
    apiKey: openAiApiKey,
    model: process.env.OVERSEER_VISION_MODEL,
    onError: (error) => console.error("Vision lane request failed", errorMessage(error)),
  });
  const runtime = await createOperatorRuntime({
    operators,
    openAiRealtime,
    visionLane,
    judgeReply: createReplyJudge(decisions),
    judgeNarration: createNarrationJudge(decisions),
    pickAnswers: createAnswerPicker(decisions),
    triageWatchEvent: createWatchTriage(decisions),
    ledger,
    hostname,
    port,
    phoneMcpKey: phoneAccess.key,
    handoffPush: process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmHandoffPush(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
    authenticate: (request): boolean | AuthPrincipal => {
      if (bearerMatches(request, token)) return { kind: "admin" };
      const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const device = ledger.authenticateAndroidDevice(supplied);
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
    createAndroidEnrollmentTicket: (request) => ledger.createAndroidEnrollmentTicket(request),
    createAndroidEnrollmentQr: issueEnrollmentQr,
    exchangeAndroidEnrollment: (request) => ledger.enrollAndroidDevice(request),
    listAndroidDevices: () => ledger.androidDevices(),
    revokeAndroidDevice: (deviceId) => ledger.revokeAndroidDevice(deviceId),
    createGeminiEphemeralToken,
    geminiEnabled: gemini,
    backgroundChecksEnabled: process.env.OVERSEER_BACKGROUND_CHECKS !== "0",
    // The T3 instance background look-ups run on, set up to read only (codex:lookup-wrapper).
    ...(process.env.OVERSEER_BACKGROUND_INSTANCE
      ? { backgroundInstance: process.env.OVERSEER_BACKGROUND_INSTANCE }
      : {}),
    onError: () => console.error("overseerd background operation failed"),
  });
  voice = runtime;

  if (enrollmentQr) {
    const origin = enrollmentQr.origin
      ? canonicalEnrollmentOrigin(enrollmentQr.origin)
      : await resolveEnrollmentOrigin();
    const issued = ledger.createAndroidEnrollmentTicket(
      enrollmentTicketRequest(origin, enrollmentQr.displayName),
    );
    await renderEnrollmentQr(issued.payload);
  }

  await publishControlToken();
  await phoneAccess.publish();
  console.log(`overseerd listening on ${runtime.server.hostname}:${runtime.port}`);
  const stop = async () => {
    await runtime.close();
    ledger.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    if (
      !(
        error instanceof StartupError ||
        error instanceof T3CredentialError ||
        error instanceof T3McpError
      )
    )
      throw error;
    console.error(`overseerd could not start: ${error.message}`);
    process.exit(1);
  });
