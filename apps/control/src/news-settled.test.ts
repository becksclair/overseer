import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether the owner heard some news on a call is decided in one place, `readHeard`. A second place
 * beside it has lost them news more than once. This lists every line in the app that can settle,
 * remove or mark as read what is still theirs to hear, and why it may.
 *
 * If this fails because of a new line, news that a call may have told them has to go through
 * `readHeard`, with a row in the table "news from any source" in `job-alerts.test.ts`. If the line
 * has nothing to do with a call, add it here with its reason.
 */
type Why =
  /** Only after `readHeard` was asked about this news. */
  | "read"
  /** What a call found while it went on. It settles nothing, and `readHeard` weighs it. */
  | "hint"
  /** Ended without a call: they saw it on a screen, read it in chat, acted on it or removed it. */
  | "owner"
  /** The news itself is over: answered elsewhere, taken back, replaced, expired or reset. */
  | "over"
  /** Nothing is settled. This writes news down, or changes something else about it. */
  | "kept"
  /** The store's own statement. Those who call it are listed too. */
  | "store";

type Site = { file: string; count: number; why: Why[]; how: string };

const site = (file: string, count: number, why: Why | Why[], how: string): Site => ({
  file: `${file}.ts`,
  count,
  why: [why].flat(),
  how,
});

/** `within` leaves out the files that never mention this, where the name means something else. */
const SITES: { what: string; pattern: RegExp; within?: RegExp; sites: Site[] }[] = [
  {
    what: "changes what a job still owes them",
    pattern:
      /\b(?:UPDATE(?: OR \w+)?|DELETE FROM|REPLACE INTO|INSERT OR REPLACE INTO)\s+job_alerts\b/gi,
    sites: [
      site(
        "job-alerts",
        9,
        ["read", "owner", "over", "kept"],
        "`#check` once its answers were read; `#checkCall` once its workers left nothing, or with " +
          "the message to the owner; `#checkItem` as `OwnPosts` settled it; `#checkPost` " +
          "once seen or alerted; `seen` on a screen; `#settleAnswers` for an answer that a later " +
          "message or request replaced; `told_at` once everything was read and its workers go on; " +
          "`rules` as saved",
      ),
      site(
        "worker-jobs",
        3,
        ["over", "kept"],
        "the job was stopped, or its end is saved in the inbox; `closeCodingQuestions` once T3 no " +
          "longer lists the question, or the owner had its job stopped; `renameCodingQuestions` " +
          "gives an open question from before the key that it would have now",
      ),
    ],
  },
  {
    what: "changes an update of a watch",
    pattern:
      /\b(?:UPDATE(?: OR \w+)?|DELETE FROM|REPLACE INTO|INSERT OR REPLACE INTO)\s+watch_events\b/gi,
    sites: [site("watch-rule-store", 3, "store", "one, all, and the oldest of an alert")],
  },
  {
    what: "changes an inbox entry",
    pattern:
      /\b(?:UPDATE(?: OR \w+)?|DELETE FROM|(?:INSERT(?: OR \w+)?|REPLACE) INTO)\s+phone_inbox_items\b/gi,
    sites: [
      site(
        "phone-errand-store",
        13,
        ["store", "over", "kept"],
        "a migration, Reset, saving and its update, a device that is well again, removing, " +
          "marking as read, what was sent on WhatsApp, expiry, and that what came of one request " +
          "expires together; more time for a question or a card that still waits; a question of an errand " +
          "once it was answered or replaced, or the errand ended, which has an entry of its own",
      ),
      site(
        "worker-jobs",
        1,
        "kept",
        "`renameCodingQuestions` gives an open question from before the key that it would have now",
      ),
    ],
  },
  {
    what: "marks an update of a watch as read",
    pattern: /\.acknowledgeUnread\(/g,
    sites: [
      site("watch-rules", 2, ["read", "store"], "`readUpdatesGiven` in the runtime calls it"),
      site(
        "t3-watch-news",
        1,
        ["read", "over", "kept"],
        "heard, answered or replaced by a newer one; anything else is in the inbox by then",
      ),
    ],
  },
  {
    what: "marks all updates of watches as read",
    pattern: /\.clearUnread\(/g,
    sites: [
      site("watch-rules", 1, "store", "passes it on"),
      site("service", 1, "owner", "they cleared all of them, which is a request of its own"),
    ],
  },
  {
    what: "marks an inbox entry as read",
    pattern: /\.markInboxItemReviewed\(/g,
    sites: [
      site(
        "job-alerts",
        2,
        ["owner", "over"],
        "the conversation was open in front of them, or a later message of hers replaced it",
      ),
      site("inbox-rows", 2, "owner", "they marked its row, in an app or by command"),
      site("card-alerts", 1, "over", "the card was answered or taken down"),
      site("t3-watch-news", 1, "over", "the request was answered"),
      site(
        "worker-jobs",
        1,
        "over",
        "`closeCodingQuestions`: it was answered, T3 no longer lists it, or its job was stopped or " +
          "handed to the owner",
      ),
    ],
  },
  {
    what: "removes an inbox entry",
    pattern: /\.removeInboxItem\(/g,
    sites: [site("inbox-rows", 1, "owner", "they removed its row, in an app or by command")],
  },
  {
    what: "writes an inbox entry, which can also set it to read or keep it from alerting",
    pattern: /\b(?:upsertInboxItem|saveJobItem|saveJobPages)\(/g,
    sites: [
      site("phone-errand-store", 3, ["store", "kept"], "the method, and the health of a device"),
      site("job-items", 5, "kept", "unread, as the callers ask"),
      site("memory-checks", 1, "kept", "the verdict is saved unread and announced as a job result"),
      site(
        "job-alerts",
        7,
        ["read", "over", "kept"],
        "the answer, a post, a priority and a note that the work has ended; only what the reading " +
          "set aside is saved as read, and what came of something that the owner had called off",
      ),
      site("t3-watch-news", 1, ["read", "kept"], "unread, quiet only if the reading was unsure"),
      site(
        "worker-jobs",
        3,
        ["over", "kept"],
        "how a coding job ended, a question of it, and what became of that",
      ),
      site("card-alerts", 1, "kept", "a card that waits"),
      site("outbound-errand", 1, "kept", "how an errand ended"),
      site(
        "incoming-call-reports",
        1,
        "kept",
        "a call that came in; unwanted calls and those without a word do not alert",
      ),
      site("whatsapp-awareness", 1, "kept", "a message"),
      site(
        "runtime",
        3,
        "kept",
        "a sign-in that is needed, an objective nobody could write of, and opening hours that she " +
          "could not write of after the call",
      ),
    ],
  },
  {
    what: "forgets how a coding job ended",
    pattern: /\bforgetCodingEnd\(/g,
    sites: [
      site("worker-jobs", 3, "over", "itself, after a Reset, and once the entry is saved"),
      site(
        "worker-lane",
        4,
        "over",
        "never sent, or stopped by request or with its goal before it ran, so nobody waits for it",
      ),
    ],
  },
  {
    what: "settles ended work",
    pattern: /\bsettle\b(?=\(|: \()/g,
    within: /\bEndedWork\b/,
    sites: [
      site(
        "own-posts",
        7,
        ["read", "owner", "over", "kept"],
        "the type; read in chat; `#isBeingRead` as `readHeard` found; a coding question that she " +
          "answered or that T3 no longer lists; posted, or in the inbox instead; in the inbox with " +
          "an alert when she cannot write",
      ),
      site(
        "job-alerts",
        15,
        ["read", "over", "kept"],
        "`#check` after its reading, also of the call where they answered its question, with the " +
          "entry unless all was heard; `#checkItem` in the inbox; both without an alert if the " +
          "owner had called off what it was for; `ofIncomingCall`, whose caller runs it as it " +
          "saves the report of the call",
      ),
      site(
        "runtime",
        3,
        ["over", "kept"],
        "late explorer facts leave the queue when considered or superseded, and opening hours that `OwnPosts` posted or that are in the inbox instead; another `settle`, of " +
          "how much effort a task takes",
      ),
      site("live-context-briefing", 1, "kept", "another `settle`, of a source that loads"),
    ],
  },
  {
    what: "takes what a call found while it goes on",
    pattern: /\bonTold\b(?!\?)|\bnoteSaid\(|\bsavedHeard\(/g,
    sites: [
      site(
        "runtime",
        13,
        "hint",
        "keeps her from saying it twice, and is weighed by `#check` for an answer and what a " +
          "worker found, by `OwnPosts` for ended work, by `savedHeard` for a rule or a reminder. " +
          "That a card still waits is only kept for the call",
      ),
      site("worker-results", 1, "store", "read by `#check` as `isHeardOnCall`"),
      site("job-alerts", 1, "hint", "read by `#check` as `isHeard`"),
    ],
  },
  {
    what: "asks whether they heard it",
    pattern: /\breadHeard\(\{|\.heardSince\(|\breadHeardOn\(/g,
    sites: [
      site("heard-on-call", 1, "store", "itself"),
      site(
        "job-alerts",
        3,
        "read",
        "the answer, what workers found, saved rules and reminders, and `heardSince` for the rest",
      ),
      site(
        "runtime",
        7,
        "read",
        "itself and `heardSince`; ended work for `OwnPosts`, work whose question they answered on " +
          "another call, updates of T3 and of other watches, opening hours for a plan of theirs, whose " +
          "rows are in `visit-after-call.test.ts`",
      ),
    ],
  },
];

const sources = readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|fixture/.test(file))
  .map((file) => ({ file, text: readFileSync(join(import.meta.dir, file), "utf8") }));

for (const { what, pattern, within, sites } of SITES)
  test(`every place that ${what}`, () => {
    const found = Object.fromEntries(
      sources
        .filter(({ text }) => !within || within.test(text))
        .map(({ file, text }) => [file, text.match(pattern)?.length ?? 0] as const)
        .filter(([, count]) => count),
    );
    const known = sites.map(({ file, why, how }) => `${file} (${why.join(", ")}): ${how}`);
    expect(
      found,
      `Every place that ${what} has to be listed with its reason. Known are:\n${known.join("\n")}`,
    ).toEqual(Object.fromEntries(sites.map(({ file, count }) => [file, count])));
  });
