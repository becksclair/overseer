import { describe, expect, test } from "bun:test";
import { COORDINATOR_REPORT_LIMITS } from "@overseer/protocol";
import { encodeCoordinatorWorkerReport } from "./coordinator-worker-report.ts";

const authentication = {
  workerPrincipalId: "authenticated-worker-1",
  reportCapability: "opaque-capability-value-that-is-long-enough-123",
} as const;

function report(overrides: Record<string, unknown> = {}) {
  return {
    voiceSessionId: "voice-1",
    delegationId: "delegation-1",
    taskId: "task-1",
    coordinatorOpenCodeSessionId: "opencode-1",
    expectedThreadGeneration: 2,
    expectedContextEpoch: 3,
    workerTaskId: "worker-task-1",
    reportId: "report-1",
    sequence: 1,
    kind: "completed",
    summary: "Focused build passed",
    provenance: { verificationState: "passed", artifactRefs: ["artifact://focused-build"] },
    ...overrides,
  };
}

describe("coordinator worker report encoder", () => {
  test("binds trusted authentication and normalizes the two retained text surfaces", () => {
    const encoded = encodeCoordinatorWorkerReport(
      report({
        summary: " \tFocused\u0000 build\n\npassed ",
        provenance: {
          verificationState: "passed",
          artifactRefs: [" artifact://focused\u0007\n build "],
        },
      }),
      authentication,
    );

    expect(encoded).toMatchObject({
      workerPrincipalId: authentication.workerPrincipalId,
      reportCapability: authentication.reportCapability,
      summary: "Focused build passed",
      provenance: { verificationState: "passed", artifactRefs: ["artifact://focused build"] },
    });
  });

  test("rejects body-supplied authentication and dedicated private payload fields", () => {
    for (const field of [
      "workerPrincipalId",
      "reportCapability",
      "rawTranscript",
      "toolOutput",
      "reasoning",
      "credential",
      "approval",
      "context",
    ])
      expect(() =>
        encodeCoordinatorWorkerReport(report({ [field]: "private" }), authentication),
      ).toThrow("unsupported field");
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({
          provenance: {
            verificationState: "passed",
            artifactRefs: [],
            rawToolOutput: "private",
          },
        }),
        authentication,
      ),
    ).toThrow("unsupported field");
  });

  test("rejects likely credentials in summaries and artifact references", () => {
    for (const value of [
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "api_key = sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "password: this-is-a-secret-password",
      "-----BEGIN PRIVATE KEY-----",
      "eyJabcdefghijk.eyJabcdefghijk.abcdefghijklmnop",
    ])
      expect(() =>
        encodeCoordinatorWorkerReport(report({ summary: value }), authentication),
      ).toThrow("likely credential material");
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({
          provenance: { verificationState: "passed", artifactRefs: ["Bearer abcdefghijklmnop"] },
        }),
        authentication,
      ),
    ).toThrow("likely credential material");
  });

  test("rejects invisible Unicode obfuscation before semantic inspection", () => {
    for (const value of [
      "sk-\u200bproj-abcdefghijklmnopqrstuvwxyz123456",
      '{"tool_\u2060output":"private result"}',
    ])
      expect(() =>
        encodeCoordinatorWorkerReport(report({ summary: value }), authentication),
      ).toThrow("unsupported invisible formatting");
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({
          provenance: {
            verificationState: "passed",
            artifactRefs: ['artifact://build?metadata={"credential\ufe0f":"private"}'],
          },
        }),
        authentication,
      ),
    ).toThrow("unsupported invisible formatting");
  });

  test("rejects transcript and tool serialization in both retained text surfaces", () => {
    for (const value of [
      '{"transcript":"private turn"}',
      '{"tool_output":"private result"}',
      "<reasoning>private chain</reasoning>",
      '{"role":"assistant","content":"private"}',
    ])
      expect(() =>
        encodeCoordinatorWorkerReport(report({ summary: value }), authentication),
      ).toThrow("serialized private worker data");
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({
          provenance: {
            verificationState: "passed",
            artifactRefs: ['artifact://build?metadata={"toolCall":"private"}'],
          },
        }),
        authentication,
      ),
    ).toThrow("serialized private worker data");
  });

  test("delegates identity, kind, sequence, and UTF-8 limits to the protocol contract", () => {
    for (const invalid of [
      { voiceSessionId: "" },
      { expectedThreadGeneration: 0 },
      { expectedContextEpoch: 0 },
      { sequence: 0 },
      { kind: "unknown" },
    ])
      expect(() => encodeCoordinatorWorkerReport(report(invalid), authentication)).toThrow();
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({ summary: `${"x".repeat(COORDINATOR_REPORT_LIMITS.maxSummaryUtf8Bytes - 1)}😀` }),
        authentication,
      ),
    ).toThrow("UTF-8");
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({
          reportId: `${"r".repeat(COORDINATOR_REPORT_LIMITS.maxReportIdUtf8Bytes - 1)}😀`,
        }),
        authentication,
      ),
    ).toThrow("UTF-8");
    expect(() =>
      encodeCoordinatorWorkerReport(
        report({
          provenance: {
            verificationState: "passed",
            artifactRefs: Array(COORDINATOR_REPORT_LIMITS.maxArtifactRefs + 1).fill("artifact://x"),
          },
        }),
        authentication,
      ),
    ).toThrow();
  });

  test("does not include authentication material in rejection errors", () => {
    let failure: unknown;
    try {
      encodeCoordinatorWorkerReport(
        report({ summary: "password: definitely-private" }),
        authentication,
      );
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).not.toContain(authentication.workerPrincipalId);
    expect(String(failure)).not.toContain(authentication.reportCapability);
  });
});
