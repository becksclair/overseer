import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { createOpenCodeOperatorManager, type OperatorProfile } from "@overseer/opencode-operator";
import { androidEnrollmentQrSchema } from "@overseer/protocol";
import { OpenAiRealtimeGateway, type FunctionCall } from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import type { AuthPrincipal } from "./service.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { createGeminiEphemeralTokenIssuer } from "./gemini-ephemeral-token.ts";
import { controlListener } from "./daemon-config.ts";
import { opencodeProjectDirectory, overseerProjectDirectory } from "./project-directory.ts";
import { ProductionCodingLeaseStore } from "./production-coding-lease.ts";
import projectPackage from "../../../package.json";
import {
  canonicalEnrollmentOrigin,
  detectEnrollmentOrigin,
  enrollmentTicketRequest,
  generatedEnrollmentLabel,
  parseEnrollmentQrArgs,
  renderEnrollmentQr,
} from "./enrollment-qr.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function operatorProfile(): OperatorProfile {
  const profile = process.env.OVERSEER_OPERATOR_PROFILE ?? "development";
  if (profile !== "development" && profile !== "release")
    throw new Error("OVERSEER_OPERATOR_PROFILE must be development or release");
  return profile;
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
  const operatorDirectory = await opencodeProjectDirectory(directory);
  const operators = createOpenCodeOperatorManager(
    process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595",
    operatorDirectory,
    operatorProfile(),
  );
  const ledgerPath = process.env.OVERSEER_DATABASE ?? `${directory}/.overseer/overseer.sqlite`;
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const ledger = new Ledger(ledgerPath);
  const productionCodingLeases = new ProductionCodingLeaseStore({
    projectDirectory: directory,
    statePath: `${ledgerPath}.production-coding-leases.json`,
  });
  const token = required("OVERSEER_CONTROL_TOKEN");
  const traceSteering = process.env.OVERSEER_ACCEPTANCE_TRACE_STEERING === "1";
  const acceptanceDelegationInstruction = process.env.OVERSEER_ACCEPTANCE_DELEGATION_INSTRUCTION;
  let handleOpenAiFunctionCall: ((call: FunctionCall) => Promise<void>) | undefined;
  let dropSidebandAfterDispatch =
    process.env.OVERSEER_ACCEPTANCE_DROP_SIDEBAND_AFTER_DISPATCH === "1";
  const openAiRealtime = new OpenAiRealtimeGateway({
    apiKey: required("OPENAI_API_KEY"),
    async onFunctionCall(call) {
      if (!handleOpenAiFunctionCall) throw new Error("Operator runtime is not ready");
      const productionCodingInstruction =
        call.name === "delegate_to_operator"
          ? await productionCodingLeases.instructionFor(call.voiceSessionId)
          : undefined;
      try {
        await handleOpenAiFunctionCall(
          (productionCodingInstruction || acceptanceDelegationInstruction) &&
            call.name === "delegate_to_operator"
            ? {
                ...call,
                instruction: productionCodingInstruction ?? acceptanceDelegationInstruction,
              }
            : call,
        );
      } catch (error) {
        if (productionCodingInstruction)
          await productionCodingLeases.cancelInstructionDispatch(call.voiceSessionId);
        throw error;
      }
      if (productionCodingInstruction)
        await productionCodingLeases.markInstructionDispatched(call.voiceSessionId);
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
    productionCodingLeases,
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
    prepareProductionCodingLease: (runId) => productionCodingLeases.prepare(runId),
    recoverProductionCodingLease: async (runId) => {
      const recovered = await productionCodingLeases.recoverFinalizedMissingFixture(
        runId,
        ({ voiceSessionId, opencodeSessionId }) =>
          ledger.hasFinalizedExactSessionDeletion(voiceSessionId) &&
          ledger.operatorBinding(voiceSessionId) === undefined &&
          ledger.operatorBindingOwner(opencodeSessionId) === undefined &&
          !ledger.sessionCatalog().sessions.some((session) => session.sessionId === voiceSessionId),
      );
      return {
        runId: recovered.runId,
        state: recovered.state,
        fixture: { present: recovered.fixture.present },
      };
    },
    productionCodingLeaseStatus: async (credential) => {
      const status = await productionCodingLeases.status(credential);
      if (status.voiceSessionId && status.opencodeSessionId) {
        const binding = ledger.operatorBinding(status.voiceSessionId);
        if (binding && binding.opencodeSessionId !== status.opencodeSessionId)
          throw new Error("Production coding lease OpenCode identity changed");
      }
      return status;
    },
    releaseProductionCodingLease: (credential) =>
      productionCodingLeases.release(credential, ({ voiceSessionId, opencodeSessionId }) => {
        const binding = ledger.operatorBinding(voiceSessionId);
        if (binding)
          throw new Error(
            binding.opencodeSessionId === opencodeSessionId
              ? "Production coding session must be deleted before fixture release"
              : "Production coding lease OpenCode identity changed",
          );
        if (
          ledger.sessionCatalog().sessions.some((session) => session.sessionId === voiceSessionId)
        )
          throw new Error("Production coding session history still exists");
      }),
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

  console.log(`overseerd listening on ${runtime.server.hostname}:${runtime.port}`);
  const stop = async () => {
    await runtime.close();
    ledger.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (import.meta.main) await main();
