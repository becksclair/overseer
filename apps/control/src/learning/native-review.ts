import type { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DaemonToolScope } from "../daemon-tool-approvals.ts";
import { type BrainEvidence, findBrainEvidence, isCorrectable } from "./brain-evidence.ts";
import { markReviewed, openHistory, recoverSkillWrites, writeLearnedSkill } from "./history.ts";
import { listArchivedSkillContents } from "./maintenance.ts";
import {
  checkSkillProtection,
  DISCOVERY_SKILL_MAX_BYTES,
  ensureProjectSubdirectory,
  LEARNED_AUTHOR,
  listSkillContents,
  parseSkillFrontmatter,
  readSkill,
  SkillWriteError,
} from "./skill.ts";

export type NativeReviewPaths = { workspace: string; ledgerPath: string; statePath: string };
const id = z.string().min(1);
const scope = { sessionId: id, ownerId: id, threadGeneration: z.int().positive() };
const triggerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("explicit"), ...scope, beforeDispatchId: id.optional() }),
  z.strictObject({ kind: z.literal("proactive"), ...scope, dispatchId: id }),
  z.strictObject({ kind: z.literal("scheduled") }),
]);

export type BrainReviewTrigger = z.infer<typeof triggerSchema>;
export type BrainReviewResult = {
  status: "no-eligible" | "unchanged" | "saved" | "updated" | "invalidated" | "failed";
};

export const TRIAGE_DEADLINE_MS = 60_000;
export type TriageVerdict = "review" | "routine" | "uncertain";
export type EvidenceTriage = (
  evidence: BrainEvidence,
  context: { signal: AbortSignal },
) => TriageVerdict | Promise<TriageVerdict>;

/**
 * Optional cheap triage for scheduled review. It is strictly one call with a hard deadline and no
 * retries. Any failure, timeout, abort or unrecognized verdict fails open to normal review.
 */
export async function runTriage(
  evidence: BrainEvidence,
  triage: EvidenceTriage | undefined,
  options: { deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<TriageVerdict> {
  if (!triage || options.signal?.aborted) return "review";
  const requested = options.deadlineMs;
  const deadlineMs =
    typeof requested === "number" && Number.isFinite(requested) && requested > 0
      ? requested
      : TRIAGE_DEADLINE_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<TriageVerdict>((resolve) => {
      let settled = false;
      const finish = (verdict: TriageVerdict) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onExternalAbort);
        resolve(verdict);
      };
      const onExternalAbort = () => {
        controller.abort();
        finish("review");
      };
      options.signal?.addEventListener("abort", onExternalAbort, { once: true });
      timer = setTimeout(() => {
        controller.abort();
        finish("review");
      }, deadlineMs);
      (async () => triage(evidence, { signal: controller.signal }))().then(
        (verdict) =>
          finish(
            verdict === "routine" || verdict === "review" || verdict === "uncertain"
              ? verdict
              : "review",
          ),
        () => finish("review"),
      );
    });
  } catch {
    return "review";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type BrainReviewOptions = {
  triage?: EvidenceTriage;
  triageDeadlineMs?: number;
  triageSignal?: AbortSignal;
};

function select(db: Database, trigger: BrainReviewTrigger) {
  switch (trigger.kind) {
    case "scheduled":
      return findBrainEvidence(db, { skipRoutineReads: true }, true);
    case "explicit":
      return findBrainEvidence(db, { ...trigger, latestOnly: true });
    case "proactive":
      return findBrainEvidence(db, { ...trigger, recoveryOnly: true });
  }
}

type Tool = BrainEvidence["requestedTools"][number];

// Only constants may become procedure text. The evidence chooses the checks and
// their order. A successful but irrelevant earlier call never becomes a step.
const checks = {
  get_current_model: {
    slug: "current-model",
    subject: "the requested model and effort",
    step: "Use `get_current_model` for the model and effort requested for this turn. Leave the actual serving model unknown.",
  },
  get_session_voice: {
    slug: "session-voice",
    subject: "the saved session voice",
    step: "Use `get_session_voice` for the saved provider and voice. A saved setting does not establish a live call.",
  },
  get_daemon_health: {
    slug: "daemon-health",
    subject: "daemon health",
    step: "Use `get_daemon_health` for local health. Report operator availability only when returned.",
  },
} satisfies Record<Tool, { slug: string; subject: string; step: string }>;
const tools = Object.keys(checks) as Tool[];

/** The read tools a procedure names by identifier. Its prose is never interpreted. */
const references = (content: string) =>
  new Set(
    tools.filter((tool) => new RegExp(`(?<![A-Za-z0-9_])${tool}(?![A-Za-z0-9_])`).test(content)),
  );

function match(content: string, wanted: Tool[]) {
  const named = references(content);
  if (!wanted.every((tool) => named.has(tool))) return;
  return named.size === wanted.length ? "exact" : "broader";
}

async function proposal(workspace: string, proof: BrainEvidence, explicit: boolean) {
  const wanted = proof.requestedTools;
  if (!explicit && !proof.recovered && wanted.length === 1) return null;
  const canonical = "check-" + wanted.map((tool) => checks[tool].slug).join("-and-");
  const catalog = await listSkillContents(workspace, { localOnly: true });
  const matches = catalog.filter((skill) => match(skill.content, wanted));
  const learned = matches.filter((skill) => skill.learned && skill.name !== "kate-learn");
  const exact = learned.filter((skill) => match(skill.content, wanted) === "exact");
  const closest = exact.length ? exact : learned;
  // Do not guess between equally close alternatives or recreate an archived procedure.
  const target =
    closest.find((skill) => skill.name === canonical) ??
    (closest.length === 1 ? closest[0] : undefined);
  const name = target?.name ?? canonical;
  if (!target && (matches.length || catalog.some((skill) => skill.name === name))) return null;
  if (
    !target &&
    (await listArchivedSkillContents(workspace)).some(
      (skill) => skill.name === name || match(skill.content, wanted),
    )
  )
    return null;
  const protection = await checkSkillProtection(workspace, name);
  if (protection.protected) return null;
  if (!!target !== protection.exists) throw new Invalidated();

  const existing = target ? await readSkill(workspace, name) : null;
  if (existing) {
    const fields = parseSkillFrontmatter(existing.content ?? "");
    if (
      !existing.learned ||
      existing.sha256 !== protection.sha256 ||
      fields?.description !== target?.description
    )
      throw new Invalidated();
    if (fields?.hidden) return null;
  }
  const description = "Check " + wanted.map((tool) => checks[tool].subject).join(" and ") + ".";
  const original =
    existing?.content ??
    `---
name: ${canonical}
description: ${description}
metadata:
  author: ${LEARNED_AUTHOR}
---

Use only the requested checks available in this conversation. If a check fails, leave its result unknown.
`;
  const steps: string[] = [];
  const order = new Set(proof.actions.map((action) => action.tool));
  for (const tool of order) {
    if (wanted.includes(tool) && !original.includes(tool)) steps.push(checks[tool].step);
  }
  if (proof.correction) {
    const { earlier, verified } = proof.correction;
    const distinction = `A check of ${checks[earlier.tool].subject} cannot establish ${checks[verified.tool].subject}. Use \`${verified.tool}\` for that question.`;
    if (!original.includes(distinction)) steps.push(distinction);
  }
  if (proof.retry) {
    const recheck =
      "If asked about operator availability and the last status is connecting, recheck `get_daemon_health` at most once. Do not poll or retry errors or denials. Only an available snapshot confirms that at least one operator was available.";
    if (!original.includes(recheck)) steps.push(recheck);
  }
  if (!steps.length) return null;
  const content = original + "\n" + steps.map((step) => "- " + step + "\n").join("");
  if (Buffer.byteLength(content) > DISCOVERY_SKILL_MAX_BYTES) return null;
  return { name, content, expected: existing?.sha256 ?? "absent" };
}

class Invalidated extends Error {}

function coreProof(item: BrainEvidence | null) {
  if (!item) return null;
  const { context: _context, budget: _budget, ...core } = item;
  return core;
}

export async function openReviewHistory({ workspace, ledgerPath, statePath }: NativeReviewPaths) {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  if (dirname(statePath) === join(workspace, ".overseer-learning"))
    await ensureProjectSubdirectory(workspace, [".overseer-learning"]);
  else await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  return openHistory(ledgerPath, statePath);
}

/** Whether what this request corrects can be learned from, as far as the record shows now. */
export async function canCorrect(
  paths: NativeReviewPaths,
  request: DaemonToolScope,
  read: string,
): Promise<boolean> {
  using history = await openReviewHistory(paths);
  return history.transaction(() => isCorrectable(history, request, read))();
}

/** One source per invocation. The host owns the run budget and the current owner/lease check. */
export async function reviewBrainTask(
  paths: NativeReviewPaths,
  input: BrainReviewTrigger,
  isCurrent: () => boolean,
  options: BrainReviewOptions = {},
): Promise<BrainReviewResult> {
  try {
    const parsed = triggerSchema.safeParse(input);
    if (!parsed.success || isCurrent() !== true) return { status: "invalidated" };
    const trigger = parsed.data;
    const { workspace } = paths;
    using history = await openReviewHistory(paths);
    await recoverSkillWrites(history);
    const proof = history.transaction(() => select(history, trigger))();
    if (!proof) {
      // Auto-review can finish before the owner asks to learn. Check the very same
      // eligible source, including its current owner and generation, without replaying it.
      if (
        trigger.kind === "explicit" &&
        findBrainEvidence(history, { ...trigger, latestOnly: true, reviewedOnly: true })
      )
        return { status: "unchanged" };
      return { status: "no-eligible" };
    }

    const expectedCore = coreProof(proof);
    const verify = () => {
      if (
        isCurrent() !== true ||
        !isDeepStrictEqual(expectedCore, coreProof(select(history, trigger)))
      )
        throw new Invalidated();
    };
    if (trigger.kind === "scheduled" && options.triage) {
      const verdict = await runTriage(proof, options.triage, {
        deadlineMs: options.triageDeadlineMs,
        signal: options.triageSignal,
      });
      if (verdict === "routine") {
        history.transaction(() => {
          verify();
          if (history.query("SELECT 1 FROM skill_writes WHERE source_ref = ?").get(proof.sourceRef))
            throw new Invalidated();
          markReviewed(history, proof.sourceRef);
        })();
        return { status: "unchanged" };
      }
    }
    const plan = await proposal(workspace, proof, trigger.kind === "explicit");
    if (!plan) {
      history.transaction(() => {
        verify();
        if (history.query("SELECT 1 FROM skill_writes WHERE source_ref = ?").get(proof.sourceRef))
          throw new Invalidated();
        markReviewed(history, proof.sourceRef);
      })();
      return { status: "unchanged" };
    }
    await writeLearnedSkill(
      history,
      workspace,
      proof.sourceRef,
      plan.name,
      plan.content,
      plan.expected,
      undefined,
      verify,
    );
    return { status: plan.expected === "absent" ? "saved" : "updated" };
  } catch (error) {
    if (
      error instanceof Invalidated ||
      (error instanceof SkillWriteError && error.code === "conflict")
    )
      return { status: "invalidated" };
    return { status: "failed" };
  }
}
