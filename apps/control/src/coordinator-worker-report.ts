import { workerReportSubmissionSchema, type WorkerReportSubmission } from "@overseer/protocol";

export type CoordinatorWorkerReportAuthentication = {
  workerPrincipalId: string;
  reportCapability: string;
};

const REPORT_FIELDS = new Set([
  "voiceSessionId",
  "delegationId",
  "taskId",
  "coordinatorOpenCodeSessionId",
  "expectedThreadGeneration",
  "expectedContextEpoch",
  "workerTaskId",
  "reportId",
  "sequence",
  "kind",
  "summary",
  "provenance",
]);

const PROVENANCE_FIELDS = new Set(["verificationState", "artifactRefs"]);
const WHITESPACE = /\s+/gu;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

const CREDENTIAL_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/iu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/iu,
  /\b(?:sk-(?:proj-)?|AIza|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9._-]{12,}/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u,
  /\b(?:api[ _-]?key|client[ _-]?secret|password|credential|access[ _-]?token|refresh[ _-]?token|authorization)\s*(?:=|:)\s*["']?\S{8,}/iu,
] as const;

const SERIALIZED_PRIVATE_PAYLOAD_PATTERNS = [
  /["'](?:raw[_-]?transcript|transcript|tool[_-]?(?:output|result|call|calls)|reasoning|credential|approval|context)["']\s*:/iu,
  /<\/?(?:raw[_-]?transcript|transcript|tool[_-]?(?:output|result|call|calls)|reasoning|credential|approval|context)(?:\s[^>]*)?>/iu,
  /["'](?:role|content)["']\s*:\s*["'](?:user|assistant|tool|system)["']/iu,
] as const;

function record(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error(`${label} must be an object`);
  return input as Record<string, unknown>;
}

function assertOnlyFields(
  input: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  if (Object.keys(input).some((key) => !allowed.has(key)))
    throw new Error(`${label} contains an unsupported field`);
}

function retainedText(input: unknown, label: string): string {
  if (typeof input !== "string") throw new Error(`${label} must be text`);
  if (DEFAULT_IGNORABLE.test(input))
    throw new Error(`${label} contains unsupported invisible formatting`);
  const withoutControls = Array.from(input, (character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 8 ||
      (codePoint >= 11 && codePoint <= 12) ||
      (codePoint >= 14 && codePoint <= 31) ||
      (codePoint >= 127 && codePoint <= 159)
      ? ""
      : character;
  }).join("");
  const normalized = withoutControls.normalize("NFKC").replace(WHITESPACE, " ").trim();
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(normalized)))
    throw new Error(`${label} contains likely credential material`);
  if (SERIALIZED_PRIVATE_PAYLOAD_PATTERNS.some((pattern) => pattern.test(normalized)))
    throw new Error(`${label} contains serialized private worker data`);
  return normalized;
}

/**
 * Converts an untrusted public worker projection into the sole report shape the ledger accepts.
 * Authentication identity and the opaque report capability come only from the trusted transport.
 */
export function encodeCoordinatorWorkerReport(
  input: unknown,
  authentication: CoordinatorWorkerReportAuthentication,
): WorkerReportSubmission {
  const report = record(input, "Worker report");
  assertOnlyFields(report, REPORT_FIELDS, "Worker report");
  const provenance = record(report.provenance, "Worker report provenance");
  assertOnlyFields(provenance, PROVENANCE_FIELDS, "Worker report provenance");
  if (!Array.isArray(provenance.artifactRefs))
    throw new Error("Worker report artifactRefs must be an array");

  return workerReportSubmissionSchema.parse({
    ...report,
    workerPrincipalId: authentication.workerPrincipalId,
    reportCapability: authentication.reportCapability,
    summary: retainedText(report.summary, "Worker report summary"),
    provenance: {
      verificationState: provenance.verificationState,
      artifactRefs: provenance.artifactRefs.map((ref) =>
        retainedText(ref, "Worker report artifact reference"),
      ),
    },
  });
}
