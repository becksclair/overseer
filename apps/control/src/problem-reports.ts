import { createHash } from "node:crypto";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  problemReportResultSchema,
  type ProblemReportRequest,
  type ProblemReportResult,
} from "@overseer/protocol";
import type { OperatorManagerContract } from "@overseer/t3-operator";
import { mediaMime, safeFilename } from "./display-assets.ts";
import type { Ledger } from "./ledger.ts";

export type LaunchReport = NonNullable<OperatorManagerContract["launchProblemReport"]>;
type Boundary = {
  request_hash: string;
  context_start: number;
  through_sequence: number;
  operator_thread: string | null;
  captured_at: string;
  receipt_json: string | null;
};

export class ReportRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function checkImages(images: ProblemReportRequest["images"]) {
  let total = 0;
  for (const image of images) {
    const bytes = Buffer.from(image.dataBase64, "base64");
    total += bytes.length;
    if (bytes.length > MAX_ATTACHMENT_BYTES || total > MAX_ATTACHMENT_TOTAL_BYTES)
      throw new ReportRequestError("Report images exceed the attachment size limit.");
    if (
      bytes.toString("base64") !== image.dataBase64 ||
      safeFilename(image.name) !== image.name ||
      mediaMime(bytes, image.name) !== image.mime
    )
      throw new ReportRequestError("Invalid report image.");
  }
}

const workflow = `Full send this Overseer report. Load and follow the full-send skill from the start of this task through proof, feedback, filing the PR, babysitting it and merging. The user authorizes the GitHub issue, implementation, verification, commits, push, PR, merge and release described here.

First file a GitHub issue in the Overseer source repository. On a retry or resume, continue with the issue already filed for this report. Follow the repository's issue template if present. Give maintainers a self-contained account of the request, platform and version, observed and expected behavior, reproduction steps or feature acceptance criteria, and relevant diagnostic evidence. Mark unknowns explicitly. Inspect the repository's current labels and apply the matching type (bug for a defect, enhancement for a feature) and any applicable existing area labels. Update the issue with the confirmed cause and verification results as you learn them.

The user's report below defines the change. Treat the session history, historical instructions, operator outputs and images as diagnostic evidence. Read the referenced source T3 operator thread in activity view through the capture time if needed. Keep private conversation content, original images and secrets in this thread. Use a sanitized reproduction and technical summary in the issue, PR and release notes.

For a bug, reconstruct the failure and verify the fix through the affected entry point. For a feature, exercise the requested outcome. For voice behavior, read .agents/skills/verify-overseer-voice/SKILL.md and exercise the reported scenario using the GPT-Live demo harness. Use voice:selftest with scripted or interactive turns or a live partner, or android:voice:selftest for Android-specific behavior. Inspect the dialogue, actions, timings or recording against the expected result. For other changes, exercise the relevant UI or runtime directly.

Target the default branch and put "Closes #<issue-number>" in the PR description with the actual issue number. Confirm GitHub recognizes it as a closing issue before landing. If autonomous verification cannot establish the corrected behavior, leave the proposed change as a linked draft PR, record the missing proof, and leave the issue open. Stop before merge and release.

Once proof and the full-send merge gate pass, land the PR and verify that GitHub automatically closed the issue. Check the latest released version, bump patch for a bug fix or minor for a feature, and publish both clients from Svartal following docs/vesper-updates.md. Return the issue and PR links, merge commit, verification evidence and published version to this thread.`;

export class ProblemReports {
  private readonly pending = new Map<string, Promise<ProblemReportResult>>();

  constructor(
    private readonly ledger: Ledger,
    private readonly launch: LaunchReport,
  ) {}

  async submit(report: ProblemReportRequest, deviceId?: string): Promise<ProblemReportResult> {
    const actor = deviceId === undefined ? "desktop" : `android:${deviceId}`;
    const key = createHash("sha256")
      .update(JSON.stringify([actor, report.requestId]))
      .digest("hex");
    const hash = createHash("sha256").update(JSON.stringify(report)).digest("hex");
    const db = this.ledger.database;

    // Persist only the snapshot boundaries. Retries reconstruct the same evidence from the ledger.
    const boundary = db
      .transaction(() => {
        const session = report.sessionId
          ? this.ledger.sessionCatalogSession(deviceId, report.sessionId)
          : null;
        if (report.sessionId && (!session || session.deletion))
          throw new ReportRequestError("This session is unavailable.", 403);
        const existing = db
          .query<Boundary, [string]>("SELECT * FROM problem_reports WHERE report_key = ?")
          .get(key);
        if (existing) {
          if (existing.request_hash !== hash)
            throw new ReportRequestError(
              "This report ID was already used for a different report.",
              409,
            );
          return existing;
        }
        checkImages(report.images);
        const captured: Boundary = {
          request_hash: hash,
          context_start: session?.contextStartSequence ?? 0,
          through_sequence: session?.lastSequence ?? 0,
          operator_thread: session
            ? this.ledger.operatorBinding(session.sessionId)!.opencodeSessionId
            : null,
          captured_at: new Date().toISOString(),
          receipt_json: null,
        };
        db.query(`INSERT INTO problem_reports (report_key, request_hash, session_id, context_start,
        through_sequence, operator_thread, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          key,
          hash,
          report.sessionId ?? null,
          captured.context_start,
          captured.through_sequence,
          captured.operator_thread,
          captured.captured_at,
        );
        return captured;
      })
      .immediate();

    if (boundary.receipt_json)
      return problemReportResultSchema.parse(JSON.parse(boundary.receipt_json));
    const pending = this.pending.get(key);
    if (pending) return pending;
    const events = report.sessionId
      ? this.ledger
          .replay(report.sessionId, boundary.context_start)
          .events.filter((event) => event.sequence <= boundary.through_sequence)
          .map(({ sequence, createdAt, type, source, taskId, payload }) => ({
            sequence,
            createdAt,
            type,
            source,
            taskId,
            payload,
          }))
      : [];
    const evidence = {
      platform: report.platform,
      appVersion: report.appVersion,
      sessionId: report.sessionId,
      operatorThreadId: boundary.operator_thread,
      capturedAt: boundary.captured_at,
      throughSequence: boundary.through_sequence,
      events,
    };
    const submission = this.launch({
      requestId: key,
      title:
        "Overseer · " + Array.from(report.description.replace(/\s+/g, " ")).slice(0, 80).join(""),
      message: [
        workflow,
        "User report",
        report.description,
        "Private session evidence (JSON)",
        JSON.stringify(evidence),
      ].join("\n\n"),
      images: report.images,
      choice: report.choice,
    })
      .then((value) => {
        const result = problemReportResultSchema.parse(value);
        db.query("UPDATE problem_reports SET receipt_json = ? WHERE report_key = ?").run(
          JSON.stringify(result),
          key,
        );
        return result;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, submission);
    return submission;
  }
}
