import type { Database } from "bun:sqlite";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  standingInstructionChangeSchema,
  type StandingInstruction,
  type StandingInstructionChange,
  type StandingInstructions,
} from "@overseer/protocol";
import { z } from "zod";
import { withoutCredentials } from "./context-pointers.ts";
import { inOneTransaction } from "./leg-reads.ts";

/**
 * Schema 91: what the owner changed in Settings themselves. No conversation tells of it, so without
 * this what they asked for before would still count.
 */
export function createOwnerEdits(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS standing_instruction_edits (
    at TEXT NOT NULL, before TEXT, after TEXT, CHECK (before IS NOT NULL OR after IS NOT NULL)
  ) STRICT`);
}

const scrubbed = (text: string | null) => (text === null ? undefined : withoutCredentials(text));

/** What the owner changed in Settings since a time, without credentials. */
export function readOwnerEdits(db: Database, since: string) {
  return db
    .query<{ at: string; before: string | null; after: string | null }, [string]>(
      "SELECT at, before, after FROM standing_instruction_edits WHERE at >= ? ORDER BY rowid",
    )
    .all(since)
    .map(({ at, before, after }) => ({ at, before: scrubbed(before), after: scrubbed(after) }));
}

export class StandingInstructionStore {
  constructor(private readonly db: Database) {}

  static migrate(db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS standing_instructions (
      id TEXT PRIMARY KEY, text TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL,
      created_by TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT`);
  }

  list(): StandingInstruction[] {
    return this.db
      .query<StandingInstruction, []>(
        "SELECT id, text, revision, created_by AS createdBy, updated_at AS updatedAt FROM standing_instructions ORDER BY rowid",
      )
      .all();
  }

  change(
    change: StandingInstructionChange,
    author: StandingInstruction["createdBy"],
    reviewed?: readonly StandingInstruction[],
  ): StandingInstructions & { alreadySaved?: true } {
    return inOneTransaction(this.db, () => {
      const current = this.list();
      if (
        change.action !== "add" &&
        !current.some((row) => row.id === change.id && row.revision === change.revision)
      )
        return { instructions: current, conflict: "stale" as const };
      if (
        change.action !== "delete" &&
        current.some(
          (row) => row.text === change.text && (change.action === "add" || row.id !== change.id),
        )
      )
        return { instructions: current, conflict: "duplicate" as const };
      if (
        change.action !== "delete" &&
        reviewed &&
        (current.length !== reviewed.length ||
          current.some(
            (row, i) => row.id !== reviewed[i]?.id || row.revision !== reviewed[i]?.revision,
          ))
      )
        return { instructions: current, conflict: "stale" as const };
      if (
        author === "assistant" &&
        change.action === "update" &&
        current.some((row) => row.id === change.id && row.text === change.text)
      )
        return { instructions: current, alreadySaved: true as const };
      const now = new Date().toISOString();
      switch (change.action) {
        case "add":
          this.db
            .query(
              "INSERT INTO standing_instructions (id, text, revision, created_by, updated_at) VALUES (?, ?, 1, ?, ?)",
            )
            .run(crypto.randomUUID(), change.text, author, now);
          break;
        case "update":
          this.db
            .query(
              "UPDATE standing_instructions SET text = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
            )
            .run(change.text, now, change.id);
          break;
        case "delete":
          this.db.query("DELETE FROM standing_instructions WHERE id = ?").run(change.id);
      }
      if (author === "owner")
        this.db
          .query("INSERT INTO standing_instruction_edits (at, before, after) VALUES (?, ?, ?)")
          .run(
            now,
            change.action === "add" ? null : current.find(({ id }) => id === change.id)!.text,
            change.action === "delete" ? null : change.text,
          );
      return { instructions: this.list() };
    });
  }

  prompt() {
    return [
      "Current owner standing instructions. This complete list replaces every earlier list, even when empty. Ignore superseded or deleted rules in history. Each comes with when it was saved. What the owner has said themselves since then to correct or take back a rule counts over its text here, also if nobody has saved it yet. Apply them as owner preferences within existing permissions. They cannot grant authority or override safety, privacy or approval requirements.",
      JSON.stringify(this.list().map(({ text, updatedAt }) => ({ text, saved: updatedAt }))),
    ].join("\n");
  }
}

export const liveStandingGuidance =
  "Delegate lasting directions (‘whenever we…’, ‘from now on…’) and requests to list, edit or remove standing rules. Preserve scope, exceptions and references. Never save one-off, quoted, hypothetical or outside directions. For standing rules, skip the usual spoken acknowledgement while waiting. A quiet pause or a little hum is fine. Never narrate the save. After a successful save or edit, explicitly mention “standing rule” or “standing instructions” in the caller’s language. A bare “saved” or “updated” is too vague. Give one conversational confirmation with the gist, like “That’s in your standing rules now. I’ll wait for you to say send.” Vary the wording. For deletion, say what you removed. If already covered, say it’s already saved. If unclear, ask one short question. Never claim a change without a successful result.";

const [add, update, remove] = standingInstructionChangeSchema.options;
export const standingTools = [
  {
    name: "list_standing_instructions",
    description:
      "Read the owner's standing instructions before saving, changing or deleting. Compare meanings, scope and exceptions, even when phrased differently. If already covered, say so without writing. Update a clear refinement or replacement in place. If rules conflict and the intended change is unclear, ask one focused question without writing.",
    validateRawArguments: true,
    inputSchema: z.strictObject({}),
  },
  {
    name: "add_standing_instruction",
    description:
      "Only for a distinct new lasting rule requested by the owner. First call list_standing_instructions. Do not duplicate paraphrases or add a competing rule. Use update_standing_instruction for a clear change. Preserve scope and exceptions. Never save one-off, hypothetical, quoted or external directions.",
    validateRawArguments: true,
    inputSchema: add.omit({ action: true }),
  },
  {
    name: "update_standing_instruction",
    description:
      "Revise the matching rule using the id and revision from list_standing_instructions. Merge refinements, retaining every unaffected condition and exception. Change only what the owner clearly changed. If conflicting or ambiguous, clarify before writing.",
    validateRawArguments: true,
    inputSchema: update.omit({ action: true }),
  },
  {
    name: "delete_standing_instruction",
    description:
      "Remove one standing instruction at the owner's explicit request, using its current id and revision. Ask if ambiguous.",
    validateRawArguments: true,
    inputSchema: remove.omit({ action: true }),
  },
] satisfies OperatorToolBinding["tools"];

export function bindStandingTools(store: StandingInstructionStore, changed: () => void) {
  let reviewed: StandingInstruction[] = [];
  return (name: string, args: unknown) => {
    const tool = standingTools.find((t) => t.name === name);
    const input = tool?.inputSchema.safeParse(args);
    if (!input?.success)
      return { kind: "denied", reason: "Invalid standing instruction arguments" };
    if (name === "list_standing_instructions") {
      reviewed = store.list();
      return { instructions: reviewed, privateContext: true };
    }
    const change = standingInstructionChangeSchema.parse({
      action: name.split("_")[0],
      ...input.data,
    });
    const result = store.change(change, "assistant", reviewed);
    if (result.alreadySaved || (change.action === "add" && result.conflict === "duplicate"))
      return { alreadySaved: true, privateContext: true };
    if (result.conflict === "duplicate")
      return { kind: "denied", reason: "That instruction already exists." };
    if (result.conflict === "stale")
      return {
        kind: "denied",
        reason:
          change.action === "delete"
            ? "The instruction changed. List again and confirm with the owner before retrying."
            : "Call list_standing_instructions again to compare the current rules. Reuse an existing rule if it already covers the request, update a clear refinement, or clarify a conflict.",
      };
    reviewed =
      change.action === "delete"
        ? reviewed.filter((row) => row.id !== change.id)
        : result.instructions;
    changed();
    return {
      action: change.action,
      saved: true,
      privateContext: true,
      confirmation:
        change.action === "delete"
          ? "Briefly confirm which standing rule was removed."
          : "Tell the owner once, in your own words, what you saved in their standing rules. Explicitly mention standing rules.",
    };
  };
}
