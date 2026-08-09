import {
  PRODUCTION_CODING_CONFIRMATION,
  PRODUCTION_CODING_LEASE_HEADER,
  type ProductionCodingLeaseStatus,
} from "../apps/control/src/production-coding-lease.ts";

export const SAGA_PRODUCTION_CODING_OPT_IN =
  "I_UNDERSTAND_THIS_RUNS_ONE_LIVE_CODING_TASK_AND_DELETES_ITS_SAGA_SESSION";

export type SagaProductionCodingInputs = {
  controlToken: string;
  nativeArtifact: string;
};

export function sagaProductionCodingInputs(
  environment: NodeJS.ProcessEnv,
): SagaProductionCodingInputs {
  if (environment.OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE !== SAGA_PRODUCTION_CODING_OPT_IN)
    throw new Error(
      `OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE must equal ${SAGA_PRODUCTION_CODING_OPT_IN}`,
    );
  if (environment.OVERSEER_CONTROL_URL !== undefined)
    throw new Error("OVERSEER_CONTROL_URL must be unset for production coding acceptance");
  const controlToken = environment.OVERSEER_CONTROL_TOKEN;
  if (!controlToken || /[\r\n]/.test(controlToken))
    throw new Error("OVERSEER_CONTROL_TOKEN is required as one protected line");
  const nativeArtifact = environment.EWC_NATIVE_ARTIFACT;
  if (!nativeArtifact?.startsWith("/"))
    throw new Error("EWC_NATIVE_ARTIFACT must be an absolute path");
  return { controlToken, nativeArtifact };
}

export function environmentWithoutSagaProductionSecrets(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const sanitized = { ...environment };
  delete sanitized.OVERSEER_CONTROL_TOKEN;
  delete sanitized.OVERSEER_PRODUCTION_CODING_LEASE;
  delete sanitized.OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE;
  delete sanitized.OVERSEER_CONTROL_URL;
  return sanitized;
}

export type LeaseHttpClient = {
  prepare(runId: string): Promise<{ credential: string; status: ProductionCodingLeaseStatus }>;
  status(credential: string): Promise<ProductionCodingLeaseStatus>;
  release(credential: string): Promise<ProductionCodingLeaseStatus>;
};

async function responseJson<T>(response: Response): Promise<T> {
  const body = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? `Saga control HTTP ${response.status}`);
  return body;
}

export function createLeaseHttpClient(baseUrl: string, controlToken: string): LeaseHttpClient {
  const request = (path: string, init: RequestInit = {}) =>
    fetch(new URL(path, baseUrl), {
      ...init,
      headers: { Authorization: `Bearer ${controlToken}`, ...init.headers },
      signal: AbortSignal.timeout(10_000),
    });
  return {
    async prepare(runId) {
      return await responseJson(
        await request("/v1/acceptance/production-coding-leases", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmation: PRODUCTION_CODING_CONFIRMATION, runId }),
        }),
      );
    },
    async status(credential) {
      return await responseJson(
        await request("/v1/acceptance/production-coding-leases/current", {
          headers: { [PRODUCTION_CODING_LEASE_HEADER]: credential },
        }),
      );
    },
    async release(credential) {
      return await responseJson(
        await request("/v1/acceptance/production-coding-leases/current", {
          method: "DELETE",
          headers: { [PRODUCTION_CODING_LEASE_HEADER]: credential },
        }),
      );
    },
  };
}

export type DeletionStatus = {
  deletionOperationId: string;
  state: "pending" | "finalized" | "failed" | "indeterminate";
};

export type ExactSessionDeletionTransport = {
  preview(sessionId: string): Promise<{ confirmationToken: string }>;
  confirm(sessionId: string, confirmationToken: string): Promise<DeletionStatus>;
  retry(deletionOperationId: string): Promise<DeletionStatus>;
  sessionExists(sessionId: string): Promise<boolean>;
};

export async function deleteExactLeaseSession(
  identity: { voiceSessionId: string; opencodeSessionId: string },
  transport: ExactSessionDeletionTransport,
): Promise<{ deletionOperationId: string; retryCount: number; verifiedAbsent: true }> {
  if (!identity.voiceSessionId || !identity.opencodeSessionId)
    throw new Error("The lease is not bound to an exact voice and OpenCode identity");
  const preview = await transport.preview(identity.voiceSessionId);
  if (!preview.confirmationToken)
    throw new Error("Exact session deletion preview returned no token");
  let status = await transport.confirm(identity.voiceSessionId, preview.confirmationToken);
  let retryCount = 0;
  while (status.state === "failed" || status.state === "indeterminate") {
    if (retryCount >= 2) throw new Error(`Exact session deletion remained ${status.state}`);
    status = await transport.retry(status.deletionOperationId);
    retryCount += 1;
  }
  if (status.state !== "finalized")
    throw new Error(`Exact session deletion did not finalize: ${status.state}`);
  if (await transport.sessionExists(identity.voiceSessionId))
    throw new Error("Exact session deletion finalized but the session still exists");
  return { deletionOperationId: status.deletionOperationId, retryCount, verifiedAbsent: true };
}

export function sanitizedProductionCodingResult(input: {
  appPassed: boolean;
  status: ProductionCodingLeaseStatus;
  deletion: { retryCount: number; verifiedAbsent: true };
  fixtureReleased: boolean;
  localFallbackAbsent: boolean;
}) {
  return {
    kind: "saga-production-coding-acceptance",
    outcome:
      input.appPassed &&
      input.status.fixture.artifactChanged &&
      JSON.stringify(input.status.fixture.files) ===
        JSON.stringify(["acceptance-target.test.ts", "acceptance-target.ts"]) &&
      input.status.instructionDispatched &&
      input.deletion.verifiedAbsent &&
      input.fixtureReleased &&
      input.localFallbackAbsent
        ? "observed-pass"
        : "failed",
    authenticatedSagaControl: true,
    exactVoiceAndOpenCodeIdentityBound:
      Boolean(input.status.voiceSessionId) && Boolean(input.status.opencodeSessionId),
    fixedCodingWorkflowCompleted: input.appPassed && input.status.fixture.artifactChanged,
    exactSessionDeletionVerified: input.deletion.verifiedAbsent,
    deletionRetryCount: input.deletion.retryCount,
    fixtureReleased: input.fixtureReleased,
    localDaemonFallbackAbsent: input.localFallbackAbsent,
  };
}
