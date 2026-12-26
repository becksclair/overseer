import type { CodingApproval } from "@overseer/protocol";
import { TOOL_INTENT_LIMITS, type ToolIntentJudge } from "@overseer/provider-openai";
import type { CodingWorkerTarget } from "@overseer/t3-operator";
import {
  APPROVAL_LIFETIME_MS,
  cardLifetime,
  daemonToolScopeKey,
  type DaemonApprovalCommand,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import type { Ledger, TaskDispatch } from "./ledger.ts";

export const codingApprovalPrefix = "daemon:coding:";

export type CodingAction = {
  [K in CodingApproval["tool"]]: Pick<Extract<CodingApproval, { tool: K }>, "tool" | "args">;
}[CodingApproval["tool"]];

/**
 * What the owner answered on its card, or that their own words already ask for exactly it. Nothing
 * if no card was shown.
 */
export type CodingConsent = (
  action: CodingAction,
  target: CodingWorkerTarget,
  context: {
    sources: readonly string[];
    mayClassify: boolean;
    /** Its request already started a job, and nobody asked for another one. */
    isSecondJob?: boolean;
    /** They declined exactly this for the same request, and have said something since. */
    wasDeclined?: boolean;
    /** It comes from a follow-up of Overseer's own, and they have said nothing since the reply. */
    isOwnerSilent?: boolean;
    signal?: AbortSignal;
  },
) => Promise<"approved" | "asked" | "declined" | "unanswered" | undefined>;

// Never forward dynamic plugin names, project IDs, args, or a worker's response to Decisions.
const knownSources = new Set([
  "background",
  "batch",
  "coding-worker",
  "daemon",
  "fastmail",
  "gmail",
  "google-calendar",
  "google-contacts",
  "google-drive",
  "hindsight",
  "node-repl",
  "obsidian",
  "portable-mcp",
  "sky-cua",
  "transcript",
  "weather",
]);

/** What layer 3 may be told of what the request had read. */
export const sourceLabels = (sources: Iterable<string>) => [
  ...new Set([...sources].map((source) => (knownSources.has(source) ? source : "unknown"))),
];

/** The dispatch of a request that layer 3 may be shown, if it is no more than the owner's words. */
export function judgedDispatch(
  ledger: Ledger,
  { sessionId, taskId, dispatchId }: DaemonToolScope,
): TaskDispatch | undefined {
  const dispatch = ledger.taskDispatchForCommand(dispatchId);
  if (
    dispatch?.ingestionPolicy === "eligible" &&
    !dispatch.requiredLookup &&
    dispatch.sessionId === sessionId &&
    dispatch.taskId === taskId &&
    !ledger.taskAttachmentRecords(dispatchId).length
  )
    return dispatch;
}

type Pending = {
  scopeKey: string;
  card: CodingApproval;
  current(): boolean;
  finish(answer: "approved" | "declined" | "unanswered"): void;
};

/**
 * The one-use permission exists only while the matching invocation is waiting. The receipt
 * acknowledges the decision. Only the worker lane can commit or recover an actual send.
 */
export class CodingApprovals {
  readonly #pending = new Map<string, Pending>();
  readonly #shutdown = new AbortController();

  constructor(
    private readonly ledger: Ledger,
    private readonly judge?: ToolIntentJudge,
  ) {}

  close() {
    this.#shutdown.abort();
  }

  currentCard(scope: DaemonToolScope) {
    const pending = this.#pending.get(scope.sessionId);
    if (pending && pending.scopeKey === daemonToolScopeKey(scope) && pending.current())
      return pending.card;
  }

  async #aligned(
    scope: DaemonToolScope,
    action: CodingAction,
    sources: readonly string[],
    signal: AbortSignal,
  ) {
    if (!this.judge || signal.aborted) return false;
    const dispatch = judgedDispatch(this.ledger, scope);
    if (
      !dispatch ||
      dispatch.transcriptTail ||
      dispatch.connectionEpoch !== scope.connectionEpoch ||
      dispatch.instruction.length > TOOL_INTENT_LIMITS.instructionChars
    )
      return false;
    const instruction = dispatch.instruction.trim();
    if (!instruction) return false;
    const { tool, args } = action;
    const exactText =
      tool === "coding_cancel" ||
      (tool === "delegate_coding" ? args.task : args.message) === instruction;
    const exactJob = tool === "delegate_coding" || instruction.includes(args.jobId);
    if (!exactText || !exactJob) return false;
    const verdict = await this.judge({
      instruction,
      tool,
      signal,
      sources: sourceLabels(sources),
      arguments: JSON.stringify({
        access: "full-access",
        destination: "owner-configured coding project",
        ...(tool !== "coding_cancel" && { textEqualsOwnerInstruction: exactText }),
        ...(tool !== "delegate_coding" && { ownerNamedExactJob: exactJob }),
      }),
    }).catch(() => undefined);
    return !signal.aborted && verdict === "aligned";
  }

  bind(
    scope: DaemonToolScope,
    current: () => boolean,
    canShow: () => boolean,
    refresh: () => void,
    /** Whether a call may go without a card. */
    mayActAlone: () => boolean,
  ): CodingConsent {
    return async (
      action,
      { projectId, instanceId, model, reasoningEffort },
      { sources, mayClassify, isSecondJob, wasDeclined, isOwnerSilent, signal: callSignal },
    ) => {
      const session = scope.sessionId;
      const signal = callSignal
        ? AbortSignal.any([callSignal, this.#shutdown.signal])
        : this.#shutdown.signal;
      const valid = () => !signal.aborted && current();
      if (!valid() || this.#pending.has(session)) return;
      if (
        mayClassify &&
        mayActAlone() &&
        (await this.#aligned(scope, action, sources, signal)) &&
        mayActAlone()
      )
        return "asked";
      if (!valid() || !canShow() || this.#pending.has(session)) return;

      const card: CodingApproval = {
        ...action,
        state: "pending",
        taskId: scope.taskId,
        approvalId: codingApprovalPrefix + crypto.randomUUID(),
        expiresAt: Date.now() + cardLifetime(scope, APPROVAL_LIFETIME_MS),
        target: { projectId, instanceId, model, reasoningEffort },
        reason: [
          isSecondJob
            ? "This request already started a coding job. Confirm that you want this one as well."
            : sources.length === 1 && sources[0] === "batch"
              ? "Kate proposed several actions together. Review this one separately."
              : sources.length > 0 &&
                "Kate saw outside content. Confirm this exact action before it goes to T3.",
          wasDeclined && "You declined exactly this before, in the same request.",
          isOwnerSilent &&
            "This comes from a check after the last reply. You have not said anything since.",
        ]
          .filter(Boolean)
          .join(" "),
      };
      return new Promise((resolve) => {
        const currentCard = () => valid() && Date.now() < card.expiresAt && canShow();
        const cancel = () => finish("unanswered");
        const timer = setInterval(() => {
          if (!currentCard()) cancel();
        }, 100);
        const finish: Pending["finish"] = (answer) => {
          clearInterval(timer);
          signal.removeEventListener("abort", cancel);
          this.#pending.delete(session);
          resolve(answer);
          if (!this.#shutdown.signal.aborted) refresh();
        };
        this.#pending.set(session, {
          scopeKey: daemonToolScopeKey(scope),
          card,
          current: currentCard,
          finish,
        });
        signal.addEventListener("abort", cancel, { once: true });
        refresh();
      });
    };
  }

  respond(command: DaemonApprovalCommand, scope: DaemonToolScope | undefined, lookup: boolean) {
    const { approvalId, decision, response } = command.payload;
    if (response !== undefined) throw new Error("Use the coding card");
    const receipt = this.ledger.commandResult(command);
    if (receipt) return receipt;
    const pending = this.#pending.get(command.sessionId);
    if (
      lookup ||
      !pending ||
      !scope ||
      pending.scopeKey !== daemonToolScopeKey(scope) ||
      command.connectionEpoch !== scope.connectionEpoch ||
      command.taskId !== scope.taskId ||
      approvalId !== pending.card.approvalId ||
      !pending.current()
    )
      throw new Error("Coding approval is stale or unavailable");
    const outcome = { status: "succeeded" as const, eventRefs: [] };
    this.ledger.database
      .transaction(() => {
        this.ledger.reserveDaemonApprovalReceipt(command);
        this.ledger.completeDaemonApprovalReceipt(command, outcome);
      })
      .immediate();
    pending.finish(decision === "approve" ? "approved" : "declined");
    return { duplicate: false, outcome };
  }
}
