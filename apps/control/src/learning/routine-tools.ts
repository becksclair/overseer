import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { acknowledge, nextEvidence, openHistory, writeLearnedSkill } from "./history.ts";
import { listSkills, readSkill, SkillWriteError } from "./skill.ts";

/** No learning run reviews more records than this, whatever its action asks for. */
export const LEARNING_RECORD_LIMIT = 12;
/** At most this many supported lessons are saved or updated in one nightly run. */
export const MAX_NIGHTLY_LESSONS = 5;

const tools = [
  {
    name: "learning_next_evidence",
    description:
      "The completed operator task to review. Returns the same record until it is written or skipped.",
    inputSchema: z.object({}).strict(),
  },
  {
    name: "learning_list_skills",
    description: "Every project skill's name, description and whether it is a learned skill.",
    inputSchema: z.object({}).strict(),
  },
  {
    name: "learning_read_skill",
    description: "A project skill's content and sha256, or a null sha256 when it is absent.",
    inputSchema: z.object({ name: z.string() }).strict(),
  },
  {
    name: "learning_write_skill",
    description:
      "Create or replace a learned skill for the current record, then acknowledge the record. `expected` is the sha256 read for it, or `absent`.",
    inputSchema: z
      .object({
        name: z.string(),
        content: z.string(),
        expected: z.union([z.literal("absent"), z.string().regex(/^[0-9a-f]{64}$/)]),
      })
      .strict(),
  },
  {
    name: "learning_skip_record",
    description: "Acknowledge the current record without writing a skill.",
    inputSchema: z.object({}).strict(),
  },
] as const;

const denied = (reason: string) => ({ kind: "denied", reason }) as const;
const inactive = denied("The learning run is no longer active");
const untrusted = (data: unknown) => ({ kind: "untrusted", source: "learning", data }) as const;

/** Thrown under the write lock when the run ended while the write waited for it. */
class Inactive extends Error {}

/**
 * Tools for one scheduled learning run. The daemon fixes the ledger, state and workspace; the
 * model only chooses what to read and how to settle each record it is served.
 */
export function learningRoutineTools({
  ledgerPath,
  statePath,
  workspace,
}: {
  ledgerPath: string;
  statePath: string;
  workspace: string;
}) {
  return {
    bind({
      runId,
      isCurrent,
      limit = LEARNING_RECORD_LIMIT,
      maxWrites = MAX_NIGHTLY_LESSONS,
    }: {
      runId: string;
      isCurrent: () => boolean;
      limit?: number;
      maxWrites?: number;
    }): OperatorToolBinding & {
      counts(): {
        runId: string;
        served: number;
        written: number;
        skipped: number;
        refused: number;
      };
      /** True while the last evidence read failed and no later read has succeeded. */
      unserved(): boolean;
      close(): Promise<void>;
    } {
      // A malformed limit falls back to the hard maximum rather than lifting it.
      const allowance = Number.isFinite(limit)
        ? Math.min(limit, LEARNING_RECORD_LIMIT)
        : LEARNING_RECORD_LIMIT;
      // A malformed or oversized write cap never lifts the hard nightly limit.
      const writeAllowance = Number.isFinite(maxWrites)
        ? Math.max(0, Math.min(Math.floor(maxWrites), MAX_NIGHTLY_LESSONS))
        : MAX_NIGHTLY_LESSONS;
      const counts = { served: 0, written: 0, skipped: 0, refused: 0 };
      let unserved = false;
      let closed = false;
      let db: Database | undefined;
      // The record being settled. A disposition applies only to the record current when it was asked.
      let current: Awaited<ReturnType<typeof nextEvidence>> = null;
      // One call at a time, so a disposition never races the record it settles.
      let queue: Promise<unknown> = Promise.resolve();

      const history = () => {
        if (!db) {
          mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
          db = openHistory(ledgerPath, statePath);
        }
        return db;
      };

      async function run(
        name: string,
        args: unknown,
        record: typeof current,
        live: () => boolean,
      ): Promise<unknown> {
        switch (name) {
          case "learning_next_evidence": {
            if (current) return untrusted(current);
            if (counts.served >= allowance || counts.written >= writeAllowance)
              return { kind: "exhausted" };
            // Brain records are settled only by the deterministic reviewer. Never
            // hand one to a model even if it arrives after the run's initial check.
            const packet = await nextEvidence(history(), "local-t3");
            if (!live()) return inactive;
            // Only a read delivered to the model, a record or an empty queue, settles a failed one.
            unserved = false;
            if (!packet) return { kind: "empty" };
            current = packet;
            counts.served++;
            return untrusted(packet);
          }
          case "learning_list_skills": {
            const skills = await listSkills(workspace);
            return live() ? untrusted(skills) : inactive;
          }
          case "learning_read_skill": {
            const skill = await readSkill(workspace, (args as { name: string }).name);
            return live() ? untrusted(skill) : inactive;
          }
          case "learning_write_skill": {
            if (!record || record !== current) return denied("That record is no longer current");
            if (counts.written >= writeAllowance) {
              counts.refused++;
              return {
                kind: "refused",
                code: "limit",
                reason: `The learning run has reached its limit of ${writeAllowance} saved lessons`,
              };
            }
            const {
              name: skill,
              content,
              expected,
            } = args as {
              name: string;
              content: string;
              expected: string;
            };
            try {
              // Once published, the write is acknowledged even if the run ends meanwhile.
              const written = await writeLearnedSkill(
                history(),
                workspace,
                record.sourceRef,
                skill,
                content,
                expected,
                () => {
                  if (!live()) throw new Inactive();
                },
              );
              current = null;
              counts.written++;
              return { kind: "written", ...written };
            } catch (error) {
              if (error instanceof Inactive) return inactive;
              if (!(error instanceof SkillWriteError)) throw error;
              counts.refused++;
              return { kind: "refused", code: error.code, reason: error.message };
            }
          }
          case "learning_skip_record": {
            if (!record || record !== current) return denied("That record is no longer current");
            // No await precedes the acknowledgement, so the liveness check just made still holds.
            await acknowledge(history(), workspace, record.sourceRef, { skipped: true });
            current = null;
            counts.skipped++;
            return { kind: "skipped" };
          }
        }
        return denied(`Unknown learning tool ${name}`);
      }

      return {
        tools,
        counts: () => ({ runId, ...counts }),
        unserved: () => unserved,
        invoke(name, args, { signal }) {
          const record = current;
          const live = () => !closed && !signal?.aborted && isCurrent();
          const tool = tools.find((candidate) => candidate.name === name);
          const parsed = tool?.inputSchema.safeParse(args);
          const result = queue.then(async () => {
            try {
              if (!live()) return inactive;
              if (parsed && !parsed.success) {
                if (name === "learning_write_skill") counts.refused++;
                return { kind: "refused", code: "invalid", reason: parsed.error.message };
              }
              return await run(name, parsed?.data, record, live);
            } catch (error) {
              // Any failure while reading evidence, liveness checks and recovery included, leaves
              // it unread.
              if (name === "learning_next_evidence") unserved = true;
              if (!(error instanceof SkillWriteError)) throw error;
              return { kind: "refused", code: error.code, reason: error.message };
            }
          });
          queue = result.catch(() => {});
          return result;
        },
        async close() {
          closed = true;
          // A write in flight still finishes its acknowledgement before the state closes.
          await queue;
          db?.close();
          db = undefined;
        },
      };
    },
  };
}
