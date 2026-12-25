import { createHash } from "node:crypto";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  problemReportResultSchema,
  type ProblemReportRequest,
  type ProblemReportResult,
} from "@overseer/protocol";
import type { OperatorManagerContract } from "@overseer/operator-contract";
import { readCleared } from "./call-limits.ts";
import { mediaMime, safeFilename } from "./display-assets.ts";
import type { Ledger } from "./ledger.ts";
import { hiddenReplies, REPLY_NOT_SHOWN } from "./source-labels.ts";
import { isNoteTurn } from "./voice-note.ts";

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

export const PROBLEM_REPORT_SKILL_PATH = ".agents/skills/handle-problem-report/SKILL.md";

const reportPrompt = `Full send this Overseer problem report, submitted from Overseer's Report problem flow. Load and follow ${PROBLEM_REPORT_SKILL_PATH} (the handle-problem-report skill) and the full-send skill from start to finish. The user authorizes the GitHub issue, implementation, verification, commits, push, PR, merge, and release described in that skill.`;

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
            ? (this.ledger.operatorBinding(session.sessionId)?.opencodeSessionId ?? null)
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
    // A coding thread reads them, so what a Reset cleared stays out, also from a retry after it. Of
    // what is left, the words that are kept out are not shown to it either.
    const cleared = report.sessionId ? readCleared(db, report.sessionId) : undefined;
    const recorded = report.sessionId
      ? this.ledger
          .replay(report.sessionId, boundary.context_start)
          .events.filter((event) => event.sequence <= boundary.through_sequence)
      : [];
    const kept = recorded.filter((event) => !cleared?.hides(event));
    const hiddenNow = () => {
      if (!report.sessionId) return () => false;
      const isHidden = hiddenReplies(db, report.sessionId);
      return (event: (typeof kept)[number]) =>
        isNoteTurn(event.eventId) || isHidden({ ...event, taskId: event.taskId ?? null });
    };
    const isHidden = hiddenNow();
    const shown = new Set<(typeof kept)[number]>();
    const events = kept.map((event) => {
      const { sequence, createdAt, type, source, taskId, payload } = event;
      const hidden = isHidden(event);
      if (!hidden) shown.add(event);
      return {
        sequence,
        createdAt,
        type,
        source,
        taskId,
        payload: hidden
          ? { text: REPLY_NOT_SHOWN, ...("code" in payload && { code: payload.code }) }
          : payload,
      };
    });
    const leftOutAfterReset = recorded.length - events.length;
    const evidence = {
      platform: report.platform,
      appVersion: report.appVersion,
      sessionId: report.sessionId,
      operatorThreadId: boundary.operator_thread,
      capturedAt: boundary.captured_at,
      throughSequence: boundary.through_sequence,
      events,
      ...(leftOutAfterReset > 0 && { leftOutAfterReset }),
    };
    const submission = this.launch({
      requestId: key,
      title:
        "Overseer · " + Array.from(report.description.replace(/\s+/g, " ")).slice(0, 80).join(""),
      message: [
        reportPrompt,
        "User report",
        report.description,
        "Private session evidence (JSON)",
        JSON.stringify(evidence),
      ].join("\n\n"),
      images: report.images,
      choice: report.choice,
      // It can take a while until T3 Code is ready for it.
      assertCurrent: () => {
        if (report.sessionId && kept.some(readCleared(db, report.sessionId).hides))
          throw new ReportRequestError(
            "The conversation was reset while the report was being sent. Send it again to report without what was cleared.",
            409,
          );
        if (report.sessionId && [...shown].some(hiddenNow()))
          throw new ReportRequestError(
            "Part of the conversation turned out to be private while the report was being sent. Send it again to report without it.",
            409,
          );
      },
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
