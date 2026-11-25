import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { androidEnrollmentQrSchema } from "@overseer/protocol";
import { OpenAiRealtimeGateway, type FunctionCall } from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import type { AuthPrincipal } from "./service.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { createGeminiEphemeralTokenIssuer } from "./gemini-ephemeral-token.ts";
import { controlListener } from "./daemon-config.ts";
import { overseerProjectDirectory } from "./project-directory.ts";
import { createT3OperatorManager } from "./t3-operator-manager.ts";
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
  const traceSteering = process.env.OVERSEER_ACCEPTANCE_TRACE_STEERING === "1";
  const acceptanceDelegationInstruction = process.env.OVERSEER_ACCEPTANCE_DELEGATION_INSTRUCTION;
  let handleOpenAiFunctionCall: ((call: FunctionCall) => Promise<void>) | undefined;
  let dropSidebandAfterDispatch =
    process.env.OVERSEER_ACCEPTANCE_DROP_SIDEBAND_AFTER_DISPATCH === "1";
  const openAiRealtime = new OpenAiRealtimeGateway({
    apiKey: required("OPENAI_API_KEY"),
    async onFunctionCall(call) {
      if (!handleOpenAiFunctionCall) throw new Error("Operator runtime is not ready");
      await handleOpenAiFunctionCall(
        acceptanceDelegationInstruction && call.name === "delegate_to_operator"
          ? { ...call, instruction: acceptanceDelegationInstruction }
          : call,
      );
      if (traceSteering && call.name === "steer_operator")
        console.log("overseerd acceptance steer handled");
      if (dropSidebandAfterDispatch && call.name === "delegate_to_operator") {
        dropSidebandAfterDispatch = false;
        if (!openAiRealtime.forceTransportDropForTest(call.voiceSessionId))
          throw new Error("Acceptance sideband transport was not connected for the forced drop");
        console.log("overseerd acceptance sideband transport drop performed");
      }
    },
    onError: (error) =>
      console.error(
        "OpenAI realtime sideband operation failed",
        traceSteering && error instanceof Error ? error.message : "",
      ),
  });
  const createGeminiEphemeralToken = process.env.GEMINI_API_KEY
    ? createGeminiEphemeralTokenIssuer({ apiKey: process.env.GEMINI_API_KEY })
    : undefined;
  const { hostname, port } = controlListener(process.env);
  const { token, publish: publishControlToken } = await resolveControlToken({
    environmentToken: process.env.OVERSEER_CONTROL_TOKEN,
    port,
  });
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
  const runtime = await createOperatorRuntime({
    operators,
    openAiRealtime,
    ledger,
    hostname,
    port,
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
    onError: () => console.error("overseerd background operation failed"),
  });
  handleOpenAiFunctionCall = runtime.handleOpenAiFunctionCall;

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
