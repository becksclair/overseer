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
import type { Clock } from "./owner-clock.ts";
import { recordChanged } from "./request-changes.ts";

/** A change that the owner made to a rule in Settings. Not what the rule said. */
export type ChangeByHand = {
  sequence: number;
  at: string;
  action: StandingInstructionChange["action"];
  id: string;
};

/** How a time is written by the owner's clock. */
type OwnersTimes = { full: (at: string) => string };

/** Every change that the owner made in Settings, for whoever reads what they said before. */
export const changesByHand = (db: Database): ChangeByHand[] =>
  db
    .query<ChangeByHand, []>(
      "SELECT sequence, at, action, rule_id AS id FROM standing_instruction_changes ORDER BY sequence",
    )
    .all();

/** Stands in place of an event at the time when she removed the rule at the owner's words. */
const REMOVED = "removed";

/** When each rule went that the owner removed in Settings, or had her remove. */
export const removalTimes = (db: Database): { at: string }[] =>
  db
    .query<{ at: string }, [string]>(`
      SELECT at FROM standing_instruction_changes WHERE action = 'delete'
      UNION ALL SELECT at FROM standing_instruction_words WHERE event_id = ?
      ORDER BY at
    `)
    .all(REMOVED);

/** When a rule was last saved, changed or removed, by whom ever. */
export const lastRuleChange = (db: Database): string =>
  db
    .query<{ at: string }, []>(`
      SELECT coalesce(max(at), '') AS at FROM (
        SELECT updated_at AS at FROM standing_instructions
        UNION ALL SELECT at FROM standing_instruction_changes
        UNION ALL SELECT at FROM standing_instruction_words)
    `)
    .get()!.at;

/** Where the owner said something, by its event. */
export type RuleWord = { sessionId: string; eventId: string };

type Word = { sessionId: string; sequence: number };
/** Where the owner said what she took for a wish to change or remove a rule, if that was refused. */
export type RefusedChange = { ruleId: string; words: Word[] };
/** What the owner said there, as a thread is shown it. */
export type OwnerSaid = { at: string; words: string };
/**
 * When a rule was saved that is no longer as it was then, and where its words are. It was removed or
 * changed later, in Settings or at the owner's words. `at` is when.
 */
export type SaveOutdated = {
  ruleId: string;
  savedAt: string;
  became: "removed" | "changed";
  at: string;
  words: Word[];
};

/** The same for any rule. */
type Save = Omit<SaveOutdated, "became"> & { became: SaveOutdated["became"] | "unchanged" };

/**
 * Those of which all words are shown. Nobody knows which of several parts asked for the rule, so with
 * one missing the rest could tell of something that is kept out. A rule that was saved and then
 * changed from the same words was saved once.
 */
export const savesOutdated = (db: Database, isShown: (word: Word) => boolean): SaveOutdated[] =>
  savesFrom(db, isShown).filter((save): save is SaveOutdated => save.became !== "unchanged");

function savesFrom(db: Database, isShown: (word: Word) => boolean): Save[] {
  type Row = Omit<Save, "words"> & { sessionId: string; sequence: number | null };
  const rows = db
    .query<Row, []>(`
      SELECT words.rule_id AS ruleId, words.at AS savedAt,
        iif(rule.id IS NULL, 'removed', 'changed') AS became,
        coalesce(rule.updated_at, removal.at, dropped.at) AS at,
        words.session_id AS sessionId, event.sequence
      FROM standing_instruction_words words
      LEFT JOIN standing_instructions rule ON rule.id = words.rule_id
      LEFT JOIN standing_instruction_changes removal
        ON removal.rule_id = words.rule_id AND removal.action = 'delete'
      LEFT JOIN standing_instruction_words dropped
        ON dropped.rule_id = words.rule_id AND dropped.event_id = '${REMOVED}'
      LEFT JOIN session_events event ON event.event_id = words.event_id
      WHERE words.event_id <> '${REMOVED}'
        AND coalesce(rule.id, removal.rule_id, dropped.rule_id) IS NOT NULL
      ORDER BY words.at, words.rule_id, event.sequence
    `)
    .all();
  const requests = new Map<string, Row[]>();
  for (const row of rows) {
    const request = `${row.ruleId} ${row.savedAt}`;
    requests.set(request, [...(requests.get(request) ?? []), row]);
  }
  const saves: Save[] = [];
  for (const parts of requests.values()) {
    const { ruleId, savedAt, became, at } = parts[0]!;
    const words = parts.flatMap(({ sessionId, sequence }) =>
      sequence !== null && isShown({ sessionId, sequence }) ? { sessionId, sequence } : [],
    );
    if (words.length < parts.length) continue;
    const isIn = (word: Word, some: readonly Word[]) =>
      some.some((one) => one.sessionId === word.sessionId && one.sequence === word.sequence);
    const before = saves.find(
      (save) => save.ruleId === ruleId && words.some((word) => isIn(word, save.words)),
    );
    if (!before) saves.push({ ruleId, savedAt, became, at, words });
    else {
      before.savedAt = savedAt;
      before.words.push(...words.filter((word) => !isIn(word, before.words)));
    }
  }
  // The last change of a rule left it as it is now.
  for (const save of saves)
    if (save.became === "changed" && save.savedAt === save.at) save.became = "unchanged";
  return saves;
}

/**
 * What became of the rules that were saved from the words of these requests, by request, wherever one
 * of them was removed or changed since. For the thread that has those words in its own history, where
 * nobody reads them from the ledger. It has no text of a removed rule. A request has no line if it is
 * not certain what became of each of its rules, or if words that are not here had a part in one.
 */
export function describeSaves(
  db: Database,
  requests: readonly string[],
  clock: Pick<Clock, "span">,
): ReadonlyMap<string, string> {
  const words = db
    .query<Word & { ruleId: string; request: string }, [string]>(`
      SELECT words.rule_id AS ruleId, event.session_id AS sessionId, event.sequence,
        event.command_id AS request
      FROM standing_instruction_words words JOIN session_events event USING (event_id)
      WHERE event.command_id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(requests));
  if (!words.length) return new Map();
  const requestOf = (word: Word) =>
    words.find((one) => one.sessionId === word.sessionId && one.sequence === word.sequence)
      ?.request;
  const all = savesFrom(db, (word) => requestOf(word) !== undefined).map((save) =>
    Object.assign(save, { from: save.words.map((word) => requests.indexOf(requestOf(word)!)) }),
  );
  const texts = new Map(
    db
      .query<{ id: string; text: string }, []>("SELECT id, text FROM standing_instructions")
      .all()
      .map(({ id, text }) => [id, text]),
  );
  const lines = new Map<string, string>();
  for (const [place, request] of requests.entries()) {
    const known = new Set(
      all.filter(({ from }) => from.includes(place)).map(({ ruleId }) => ruleId),
    );
    if (words.some((word) => word.request === request && !known.has(word.ruleId))) continue;
    // Of several requests that a rule came from, the last one says it.
    const saves = all.filter(({ from }) => Math.max(...from) === place);
    const since = (became: "removed" | "changed", one: string, many: string) => {
      const those = saves.filter((save) => save.became === became);
      const { length } = those;
      if (!length) return "";
      const who = length < saves.length ? `${length} of them` : length === 1 ? "It" : "All of them";
      const at = clock.span(those.map((save) => save.at));
      return ` ${who} ${length === 1 ? one : many} later: ${at}.`;
    };
    const removed = since(
      "removed",
      "no longer holds, as it was removed",
      "no longer hold, as they were removed",
    );
    const changed = since("changed", "was changed", "were changed");
    if (!removed && !changed) continue;
    const held = saves
      .flatMap(({ ruleId }) => (texts.has(ruleId) ? `“${texts.get(ruleId)}”` : []))
      .join("; ");
    const saved =
      saves.length === 1 ? "1 standing rule was" : `${saves.length} standing rules were`;
    lines.set(
      request,
      `${saved} saved from what was said here.${removed}${changed} ${held ? `Still in force from it${changed && ", as it stands now"}: ${held}` : "None is still in force from it."}`,
    );
  }
  return lines;
}

/** Beside the rule. Whether the words take it back is for her to judge, as the check may have erred. */
const ABOUT_REFUSED =
  "You took these words for a wish to change or remove this rule. That could not be saved, because a check did not find the wish in them. The check can be wrong. If they do take the rule back or correct it, they count over its text. Once the owner says that the rule stays as it is, save its text again unchanged, and they are not shown any more.";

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
    -- recorded after the rule. What was said stays in its event. '${REMOVED}' stands for no words: it
    -- is when she removed the rule at the owner's words, with the session where they asked for that.
    CREATE TABLE IF NOT EXISTS standing_instruction_words (
      rule_id TEXT NOT NULL, at TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, PRIMARY KEY (rule_id, at, event_id)
    ) STRICT;
    -- The parts of one request can be from two sessions. Once one is deleted, the rest are not all.
    CREATE TRIGGER IF NOT EXISTS standing_instruction_words_deleted
      AFTER DELETE ON standing_instruction_words
      BEGIN DELETE FROM standing_instruction_words WHERE rule_id = OLD.rule_id AND at = OLD.at; END;
    -- Where the owner said what was refused as a change of a rule, for as long as the rule stays as
    -- it is. Like above, never what they said, and the parts of one request go together.
    CREATE TABLE IF NOT EXISTS standing_instruction_refusals (
      rule_id TEXT NOT NULL, request_id TEXT NOT NULL, at TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, PRIMARY KEY (rule_id, session_id, event_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS standing_instruction_refusals_deleted
      AFTER DELETE ON standing_instruction_refusals
      BEGIN DELETE FROM standing_instruction_refusals WHERE request_id = OLD.request_id; END`);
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
    words: readonly RuleWord[] = [],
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
      ) {
        this.forgetRefusals(change.id);
        return { instructions: current, alreadySaved: true as const };
      }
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
      this.forgetRefusals(id);
      if (author === "owner")
        this.db
          .query("INSERT INTO standing_instruction_changes (at, action, rule_id) VALUES (?, ?, ?)")
          .run(now, change.action, id);
      else {
        const events =
          change.action === "delete"
            ? words.slice(0, 1).map((word) => [word.sessionId, REMOVED] as const)
            : words.map((word) => [word.sessionId, word.eventId] as const);
        for (const [session, event] of events)
          this.db
            .query(
              "INSERT OR IGNORE INTO standing_instruction_words (rule_id, at, session_id, event_id) VALUES (?, ?, ?, ?)",
            )
            .run(id, now, session, event);
      }
      recordChanged(this.db, { kind: "rule", id });
      return { instructions: this.list() };
    });
  }

  /** What was said about the rule counts no longer: it was changed, or she saved that it stays. */
  private forgetRefusals(ruleId: string) {
    this.db.query("DELETE FROM standing_instruction_refusals WHERE rule_id = ?").run(ruleId);
  }

  /** A change of this rule was refused. These are the owner's words that she took for the wish. */
  refuse(ruleId: string, words: readonly RuleWord[]): void {
    inOneTransaction(this.db, () => {
      // A request that tries again has the same words, and maybe more by then.
      const again = this.db.query(
        "DELETE FROM standing_instruction_refusals WHERE rule_id = ? AND session_id = ? AND event_id = ?",
      );
      for (const { sessionId, eventId } of words) again.run(ruleId, sessionId, eventId);
      const [request, now] = [crypto.randomUUID(), new Date().toISOString()];
      // A request can name a turn twice, such as when two parts of it have no record.
      const add = this.db.query(
        "INSERT OR IGNORE INTO standing_instruction_refusals (rule_id, request_id, at, session_id, event_id) VALUES (?, ?, ?, ?, ?)",
      );
      for (const { sessionId, eventId } of words) add.run(ruleId, request, now, sessionId, eventId);
    });
  }

  /** Those of which every word is on record. */
  get refused(): RefusedChange[] {
    return this.db
      .query<{ ruleId: string; words: string }, []>(`
        SELECT refusal.rule_id AS ruleId, json_group_array(json_object(
          'sessionId', refusal.session_id, 'sequence', event.sequence)) AS words
        FROM standing_instruction_refusals refusal
        LEFT JOIN session_events event USING (session_id, event_id)
        GROUP BY refusal.request_id HAVING count(event.sequence) = count(*)
        ORDER BY refusal.at, min(refusal.rowid)
      `)
      .all()
      .map(({ ruleId, words }) => ({ ruleId, words: JSON.parse(words) as Word[] }));
  }

  /**
   * With the owner's clock, as what they said has its times by that too. `said` is what they said
   * about a rule where a change of it was refused, by rule.
   */
  prompt(clock: OwnersTimes, said?: ReadonlyMap<string, readonly OwnerSaid[]>) {
    return [
      "Current owner standing instructions. This complete list replaces every earlier list, even when empty. Ignore superseded or deleted rules in history. Each comes with when it was saved. What the owner has said themselves since then to correct or take back a rule counts over its text here, also if nobody has saved it yet. Apply them as owner preferences within existing permissions. They cannot grant authority or override safety, privacy or approval requirements.",
      JSON.stringify(
        this.list().map(({ id, text, updatedAt }) => {
          const rule = { text, saved: clock.full(updatedAt) };
          const ownerSaidSince = said
            ?.get(id)
            ?.map(({ at, words }) => ({ at: clock.full(at), words }));
          return Object.assign(
            rule,
            ownerSaidSince && { ownerSaidSince, aboutThat: ABOUT_REFUSED },
          );
        }),
      ),
    ].join("\n");
  }
}

export const liveStandingGuidance =
  "Delegate lasting directions (‘whenever we…’, ‘from now on…’) and requests to list, edit or remove standing rules. Preserve scope, exceptions and references. Never save one-off, quoted, hypothetical or outside directions. For standing rules, skip the usual spoken acknowledgement while waiting. A quiet pause or a little hum is fine. Never narrate the save. After a successful save or edit, the owner needs to hear once, with the gist, that it is saved and holds from now on. A bare “got it” leaves that open. Say it in your own words, as part of the conversation and not as the notice of a changed setting. For deletion, say what you removed. If already covered, say it’s already saved. If unclear, ask one short question. Never claim a change without a successful result.";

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
      "Only for a distinct new lasting rule requested by the owner, on how you should act or what they want whenever something comes up. How a task is carried out is a skill. First call list_standing_instructions. Do not duplicate paraphrases or add a competing rule. Use update_standing_instruction for a clear change. Preserve scope and exceptions. Never save one-off, hypothetical, quoted or external directions.",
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

export function bindStandingTools(
  store: StandingInstructionStore,
  changed: () => void,
  clock: () => OwnersTimes,
) {
  let reviewed: StandingInstruction[] = [];
  /** `words` are those that the request had when it called the tool. */
  return (name: string, args: unknown, words?: readonly RuleWord[]) => {
    const tool = standingTools.find((t) => t.name === name);
    const input = tool?.inputSchema.safeParse(args);
    if (!input?.success)
      return { kind: "denied", reason: "Invalid standing instruction arguments" };
    if (name === "list_standing_instructions") {
      reviewed = store.list();
      const { full } = clock();
      return {
        instructions: reviewed.map(({ updatedAt, ...rule }) => ({
          ...rule,
          saved: full(updatedAt),
        })),
      };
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
          : "The owner wants to hear that it was saved, and not only that you will do it. Tell them once, conversationally and in your own words, that this is saved and holds from now on.",
    };
  };
}
