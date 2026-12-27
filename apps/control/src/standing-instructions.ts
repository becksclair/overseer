import type { Database } from "bun:sqlite";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  standingInstructionChangeSchema,
  type StandingInstruction,
  type StandingInstructionChange,
  type StandingInstructions,
} from "@overseer/protocol";
import { z } from "zod";
import { inOneTransaction } from "./leg-reads.ts";

/** A change that the owner made to a rule in Settings. Not what the rule said. */
export type ChangeByHand = {
  sequence: number;
  at: string;
  action: StandingInstructionChange["action"];
  id: string;
};

/** Every change that the owner made in Settings, for whoever reads what they said before. */
export const changesByHand = (db: Database): ChangeByHand[] =>
  db
    .query<ChangeByHand, []>(
      "SELECT sequence, at, action, rule_id AS id FROM standing_instruction_changes ORDER BY sequence",
    )
    .all();

/** The owner's words that a change is made from, by their events. */
export type RuleWords = { sessionId: string; events: readonly string[] };

/** When a rule was saved that the owner has since removed in Settings, and where its words are. */
export type SaveUndone = {
  savedAt: string;
  removedAt: string;
  words: { sessionId: string; sequence: number }[];
};

/**
 * Those of which all words are shown. Nobody knows which of several parts asked for the rule, so with
 * one missing the rest could tell of something that is kept out.
 */
export function savesUndone(
  db: Database,
  isShown: (words: SaveUndone["words"][number]) => boolean,
): SaveUndone[] {
  const saves = new Map<string, SaveUndone & { isWhole: boolean }>();
  const rows = db
    .query<
      {
        ruleId: string;
        savedAt: string;
        removedAt: string;
        sessionId: string;
        sequence: number | null;
      },
      []
    >(`
      SELECT words.rule_id AS ruleId, words.at AS savedAt, removal.at AS removedAt,
        words.session_id AS sessionId, event.sequence
      FROM standing_instruction_changes removal
      JOIN standing_instruction_words words ON words.rule_id = removal.rule_id
      LEFT JOIN session_events event ON event.event_id = words.event_id
      WHERE removal.action = 'delete'
      ORDER BY words.at, words.rule_id
    `)
    .all();
  for (const { ruleId, savedAt, removedAt, sessionId, sequence } of rows) {
    const key = `${ruleId} ${savedAt}`;
    const save = saves.get(key) ?? { savedAt, removedAt, words: [], isWhole: true };
    saves.set(key, save);
    if (sequence !== null && isShown({ sessionId, sequence }))
      save.words.push({ sessionId, sequence });
    else save.isWhole = false;
  }
  return [...saves.values()].filter(({ isWhole }) => isWhole);
}

export class StandingInstructionStore {
  constructor(private readonly db: Database) {}

  static migrate(db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS standing_instructions (
      id TEXT PRIMARY KEY, text TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL,
      created_by TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    -- Those by the owner in Settings, where no conversation has them. Never what a rule said.
    CREATE TABLE IF NOT EXISTS standing_instruction_changes (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('add', 'update', 'delete')), rule_id TEXT NOT NULL
    ) STRICT;
    -- Where the owner said what a rule was saved from, and when that was. A turn of a call can be
    -- recorded after the rule. What was said stays in its event.
    CREATE TABLE IF NOT EXISTS standing_instruction_words (
      rule_id TEXT NOT NULL, at TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, PRIMARY KEY (rule_id, at, event_id)
    ) STRICT`);
  }

  get byHand(): ChangeByHand[] {
    return changesByHand(this.db);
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
    words?: RuleWords,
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
      const id = change.action === "add" ? crypto.randomUUID() : change.id;
      switch (change.action) {
        case "add":
          this.db
            .query(
              "INSERT INTO standing_instructions (id, text, revision, created_by, updated_at) VALUES (?, ?, 1, ?, ?)",
            )
            .run(id, change.text, author, now);
          break;
        case "update":
          this.db
            .query(
              "UPDATE standing_instructions SET text = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
            )
            .run(change.text, now, id);
          break;
        case "delete":
          this.db.query("DELETE FROM standing_instructions WHERE id = ?").run(id);
      }
      if (author === "owner")
        this.db
          .query("INSERT INTO standing_instruction_changes (at, action, rule_id) VALUES (?, ?, ?)")
          .run(now, change.action, id);
      // They asked for this one to go, so what they said last about it holds.
      else if (change.action === "delete")
        this.db.query("DELETE FROM standing_instruction_words WHERE rule_id = ?").run(id);
      else
        for (const event of words?.events ?? [])
          this.db
            .query(
              "INSERT OR IGNORE INTO standing_instruction_words (rule_id, at, session_id, event_id) VALUES (?, ?, ?, ?)",
            )
            .run(id, now, words!.sessionId, event);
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
  /** `words` are those that the request had when it called the tool. */
  return (name: string, args: unknown, words?: RuleWords) => {
    const tool = standingTools.find((t) => t.name === name);
    const input = tool?.inputSchema.safeParse(args);
    if (!input?.success)
      return { kind: "denied", reason: "Invalid standing instruction arguments" };
    if (name === "list_standing_instructions") {
      reviewed = store.list();
      return { instructions: reviewed };
    }
    const change = standingInstructionChangeSchema.parse({
      action: name.split("_")[0],
      ...input.data,
    });
    const result = store.change(change, "assistant", reviewed, words);
    if (result.alreadySaved || (change.action === "add" && result.conflict === "duplicate"))
      return { alreadySaved: true };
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
      confirmation:
        change.action === "delete"
          ? "Briefly confirm which standing rule was removed."
          : "Tell the owner once, in your own words, what you saved in their standing rules. Explicitly mention standing rules.",
    };
  };
}
