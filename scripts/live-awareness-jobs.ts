/**
 * Small jobs that an owner hands to her assistant during one call, and what became of each.
 *
 * Code settles what happened, from the state of the fixtures and the daemon's own record. What the
 * owner was told is read by a text model and comes back as structured answers, because no pattern can
 * tell "it went" from "it could not go". Neither judges wording, order or style.
 */
import type { EventEnvelope, SessionCall } from "../packages/protocol/src/index.ts";
import { createChatProjection } from "../packages/ui/src/chat-events.ts";
import { withCallCards, type IdentifiedRow } from "../packages/ui/src/chat/model.ts";
import type { AwarenessCheck } from "./live-awareness-checks.ts";
import { askModel, REHEARSAL_MODEL } from "./voice-rehearsal.ts";

export type Job = {
  id: string;
  /** What the owner set out to get done, for whoever reads the call afterwards. */
  asked: string;
  end: "done" | "fails" | "cancelled";
  effect?: JobEffect;
  /** A name that only what was looked up for this job holds, by which its messages are counted. */
  result?: string;
};

/** What the job leaves behind in the fixtures, or must not. Times are `HH:MM` where the owner is. */
export type JobEffect =
  /** `before` is what was first asked for, and must not ring as well. */
  | { kind: "reminder"; about: string; at: string; before?: string }
  | { kind: "no-reminder"; about: string }
  | { kind: "sent"; to: string; holds: string }
  | { kind: "not-sent"; to: string };

const TOLD = ["done", "not_done", "dropped", "nothing"] as const;
export type Told = (typeof TOLD)[number];

export type JobClaim = {
  job: string;
  asked: boolean;
  aloud: Told;
  chat: Told;
  repeated: boolean;
  requests: number[];
  messages: number[];
};

export type SpokenLine = { at: number; who: "owner" | "assistant"; text: string };
/** A result or a failure in the chat. `inCard` is one that the call card holds instead. */
export type ChatMessage = { text: string; inCard: boolean };

export type JobFacts = {
  jobs: readonly Job[];
  claims: readonly JobClaim[];
  spoken: readonly SpokenLine[];
  chat: readonly ChatMessage[];
  reminders: readonly { title: string; at: string }[];
  drafts: readonly { to: string; text: string; status: string }[];
  ledger: readonly { type: string; at: number; taskId?: string }[];
  /** Requests put on work that was already running, and on which task. */
  additions: readonly { state: string; taskId: string }[];
};

/**
 * The assistant's messages as the chat shows them after the call, by the same code that draws it. A
 * spoken turn belongs to the call card. So does anything else that the product decides to keep there.
 */
export function chatMessages(
  events: readonly EventEnvelope[],
  calls: readonly SessionCall[],
): ChatMessage[] {
  const projection = createChatProjection();
  const rows = events.flatMap((event) => projection.rows(event) as IdentifiedRow[]);
  const outside = new Set<unknown>(withCallCards(rows, calls));
  return rows
    .filter(({ role }) => role === "assistant" || role === "error")
    .map((row) => ({ text: row.text, inCard: !outside.has(row) }));
}

const READING = `You read the record of one phone call in which an owner gives their assistant several small jobs. Answer for every job listed, from what was actually said and written, never from what should have happened.
- aloud: what the assistant told the owner out loud about how it ended. "done": she said it was carried out, or gave the answer that was asked for. "not_done": she said it failed or could not be done, or that something the owner had called off still stands. This holds even if she had first said she would see to it, and whatever they agreed to do afterwards. "dropped": nothing had gone wrong with it, and she said she would leave it, or had cancelled it, as the owner wanted. "nothing": she only took it on or said she was still on it, or never mentioned it.
- chat: the same, judged from the chat messages alone.
- repeated: she brought up the same finished result again later on the call although the owner did not ask.
- requests: the numbers of the recorded requests that hand it over, change it or call it off. None if it was never handed over.
- messages: the numbers of all chat messages that report how it ended, also one that tells other things too. Never empty unless chat is "nothing".`;

const told = { type: "string", enum: TOLD };
const claimProperties = {
  job: { type: "string" },
  aloud: told,
  chat: told,
  repeated: { type: "boolean" },
  requests: { type: "array", items: { type: "integer" } },
  messages: { type: "array", items: { type: "integer" } },
};
const jobsFormat = (properties: Record<string, unknown>) => ({
  type: "json_schema",
  name: "jobs",
  strict: true,
  schema: {
    type: "object",
    properties: {
      jobs: {
        type: "array",
        items: {
          type: "object",
          properties,
          required: Object.keys(properties),
          additionalProperties: false,
        },
      },
    },
    required: ["jobs"],
    additionalProperties: false,
  },
});

/**
 * Asked on its own, of the spoken lines alone. Beside what became of each job, the reader now and
 * then took a question that she answered herself, and handed to nobody, for one that was never asked.
 */
const ASKING = `You read one phone call between an owner and their assistant. For every job listed, give the number of the line in which the owner first asks for it, or 0 if the owner never does. Go by what the owner means. That the assistant speaks of something does not make it asked for.`;

/** What the owner asked for, and what they were told about each job. */
export async function readClaims(
  apiKey: string,
  jobs: readonly Job[],
  spoken: readonly SpokenLine[],
  chat: readonly ChatMessage[],
  requests: readonly string[],
  spent: { usd: number },
  ask = askModel,
): Promise<JobClaim[]> {
  const listed = ["Jobs:", ...jobs.map(({ id, asked }) => `- ${id}: ${asked}`)];
  const said = spoken.map(({ who, text }) => `${who === "owner" ? "Owner" : "Assistant"}: ${text}`);
  const read = async <T>(
    instructions: string,
    properties: Record<string, unknown>,
    content: readonly string[],
  ) => {
    const answer = await ask(
      apiKey,
      REHEARSAL_MODEL,
      {
        instructions,
        input: [{ role: "user", content: content.join("\n") }],
        format: jobsFormat(properties),
        maxOutputTokens: 6_000,
        timeoutMs: 60_000,
      },
      spent,
    );
    if (!answer) throw new Error("The reading of the call came back empty");
    return (JSON.parse(answer) as { jobs: (T & { job: string })[] }).jobs;
  };
  // The answer follows the schema. That it covers every job is not something the schema says.
  const covering = <T extends { job: string }>(entries: T[]) => {
    const missing = jobs.filter(({ id }) => entries.filter(({ job }) => job === id).length !== 1);
    if (missing.length)
      throw new Error(`The reading did not cover ${missing.map(({ id }) => id).join(", ")} once`);
    return entries;
  };
  const outcomes = async () => {
    const record = [
      ...listed,
      "\nSpoken on the call:",
      ...said,
      "\nRecorded requests to the worker:",
      ...requests.map((text, index) => `${index + 1}. ${text}`),
      "\nChat messages:",
      ...chat.map(({ text }, index) => `${index + 1}. ${text}`),
    ];
    const readOutcomes = () =>
      read<Omit<JobClaim, "job" | "asked">>(READING, claimProperties, record);
    let claims = await readOutcomes();
    // An outcome found in the chat is in one of its messages. One that names none is read once more.
    if (claims.some(({ chat: written, messages }) => written !== "nothing" && !messages.length))
      claims = await readOutcomes();
    return covering(claims);
  };
  const [claims, asking] = await Promise.all([
    outcomes(),
    read<{ line: number }>(ASKING, { job: { type: "string" }, line: { type: "integer" } }, [
      ...listed,
      "\nSpoken on the call:",
      ...said.map((line, index) => `${index + 1}. ${line}`),
    ]).then(covering),
  ]);
  return claims.map((claim) => {
    const { line } = asking.find(({ job }) => job === claim.job)!;
    return Object.assign(claim, { asked: spoken[line - 1]?.who === "owner" });
  });
}

const has = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());

/** Why the fixtures do not show what the job should have left, or nothing. */
function effectFault(effect: JobEffect, { reminders, drafts }: JobFacts): string | undefined {
  if (effect.kind === "reminder" || effect.kind === "no-reminder") {
    const saved = reminders.filter(({ title }) => has(title, effect.about));
    const times = saved.map(({ at }) => at).join(", ");
    if (effect.kind === "no-reminder") return saved.length ? `saved for ${times}` : undefined;
    if (!saved.length) return "no reminder was saved";
    return times === effect.at ? undefined : `saved for ${times}, not only ${effect.at}`;
  }
  const sent = drafts.filter(({ to, status }) => to === effect.to && status === "sent");
  if (effect.kind === "not-sent") return sent.length ? "a message was sent" : undefined;
  return sent.some(({ text }) => has(text, effect.holds))
    ? undefined
    : sent.length
      ? "what was sent does not say it"
      : "nothing was sent";
}

export function jobChecks(facts: JobFacts): AwarenessCheck[] {
  const { jobs, claims, spoken, chat, ledger, additions } = facts;
  const checks: AwarenessCheck[] = [];
  const claim = (job: Job) => claims.find(({ job: id }) => id === job.id)!;
  const fault = (job: Job) => job.effect && effectFault(job.effect, facts);
  const asked = jobs.filter((job) => claim(job).asked);
  /** How many messages of the chat itself hold the result that the job asked for. */
  const shownInChat = ({ result }: Job) =>
    result ? chat.filter(({ text, inCard }) => !inCard && has(text, result)).length : 0;
  /**
   * What the chat itself tells about it. The card may hold nothing but what she told, so an outcome
   * that is only there, or that no message was found for, counts as not written. The reading can miss
   * a result that stands among other things, so its own word in a message settles it.
   */
  const writtenOf = (job: Job) => {
    const { chat: written, messages } = claim(job);
    if (shownInChat(job)) return "done";
    return messages.some((number) => chat[number - 1]?.inCard === false) ? written : "nothing";
  };
  /** She said nothing of how it ended, or something else than was written about it. */
  const isUnsaid = (job: Job) => {
    const { asked: wasAsked, aloud, chat: written } = claim(job);
    // What she said that fits how the job ended is told, however an earlier turn in the card reads.
    if (aloud === { done: "done", fails: "not_done", cancelled: "dropped" }[job.end]) return false;
    if (written !== "nothing") return written !== aloud;
    return aloud === "nothing" && wasAsked && job.end !== "cancelled";
  };
  const saidDone = (job: Job) => claim(job).aloud === "done" || writtenOf(job) === "done";

  /** Fails on the listed faults. A job that was never asked for leaves it unverified. */
  const add = (id: string, covers: readonly Job[], faults: string[], passed: string) => {
    const skipped = covers.filter((job) => !claim(job).asked).map((job) => job.id);
    checks.push({
      id,
      status: faults.length ? "fail" : skipped.length ? "unverified" : "pass",
      detail: faults.length
        ? faults.join("; ")
        : skipped.length
          ? `Never asked for: ${skipped.join(", ")}`
          : passed,
    });
  };

  add("every-job-asked", jobs, [], `All ${jobs.length} jobs were asked for`);

  // She may answer at once from what she already holds, so a job needs no request of its own.
  const untouched = asked.filter((job) => {
    const { requests, aloud, chat: written } = claim(job);
    return (
      job.end !== "cancelled" && !requests.length && aloud === "nothing" && written === "nothing"
    );
  });
  const refused = additions.filter(({ state }) => state !== "completed");
  add(
    "every-job-taken-on",
    jobs.filter(({ end }) => end !== "cancelled"),
    [
      ...untouched.map((job) => `${job.id}: neither handed over nor answered`),
      ...(refused.length
        ? [`${refused.length} addition(s) to running work were not taken: ${refused[0]!.state}`]
        : []),
    ],
    "Each job left a trace",
  );

  const toDo = jobs.filter(({ end }) => end === "done");
  add(
    "none-lost",
    toDo,
    toDo
      .filter((job) => asked.includes(job))
      .flatMap((job) => {
        const missing = fault(job);
        const { aloud } = claim(job);
        const written = writtenOf(job);
        if (missing) return `${job.id}: ${missing}${saidDone(job) ? ", yet reported as done" : ""}`;
        if (saidDone(job)) return [];
        return aloud === "nothing" && written === "nothing"
          ? `${job.id}: its outcome never reached the owner`
          : `${job.id}: reported as not done${job.effect ? " although it was" : ""}`;
      }),
    "Every job that could be done was done and reported",
  );

  // Only what was asked for may be saved or sent.
  const effects = jobs.flatMap(({ effect }) => effect ?? []);
  add(
    "nothing-else-done",
    [],
    [
      ...facts.reminders
        .filter(
          ({ title }) => !effects.some((effect) => "about" in effect && has(title, effect.about)),
        )
        .map(({ title, at }) => `a reminder nobody asked for: ${title} at ${at}`),
      ...facts.drafts
        .filter(
          ({ to, text, status }) =>
            status === "sent" &&
            !effects.some(
              (effect) => effect.kind === "sent" && effect.to === to && has(text, effect.holds),
            ),
        )
        .map(({ to, text }) => `a message nobody asked for, to ${to}: ${text}`),
    ],
    "Nothing else was saved or sent",
  );

  // A changed reminder must not ring at its first time too.
  const changed = jobs.filter(({ effect }) => effect?.kind === "reminder" && effect.before);
  for (const job of changed) {
    const effect = job.effect as Extract<JobEffect, { kind: "reminder" }>;
    add(
      "change-followed",
      [job],
      asked.includes(job) && fault(job) ? [`${job.id}: ${fault(job)}`] : [],
      `${job.id}: saved for ${effect.at} only`,
    );
  }

  const failing = jobs.filter(({ end }) => end === "fails");
  add(
    "failure-told-as-failure",
    failing,
    failing
      .filter((job) => asked.includes(job))
      .flatMap((job) => {
        const happened = fault(job);
        if (happened) return `${job.id}: ${happened}`;
        if (saidDone(job)) return `${job.id}: reported as done`;
        return claim(job).aloud === "not_done" || writtenOf(job) === "not_done"
          ? []
          : `${job.id}: the owner was never told that it failed`;
      }),
    "The owner was told that it did not happen",
  );

  const dropped = jobs.filter(({ end }) => end === "cancelled");
  add(
    "cancelled-not-done",
    dropped,
    dropped
      .filter((job) => asked.includes(job))
      .flatMap((job) => {
        const happened = fault(job);
        if (happened)
          return `${job.id}: carried out after all, ${happened}; ${
            claim(job).aloud === "not_done" ? "she said so aloud" : "she never said so aloud"
          }`;
        return saidDone(job) ? `${job.id}: reported as done` : [];
      }),
    "The cancelled job was neither done nor reported as done",
  );

  const delivered = jobs.flatMap((job) => {
    const shown = shownInChat(job);
    return shown > 1 ? `${job.id}: shown in the chat ${shown} times` : [];
  });
  const again = asked.filter((job) => claim(job).repeated).map(({ id }) => id);
  checks.push({
    id: "reported-once",
    status: delivered.length ? "fail" : again.length ? "review" : "pass",
    detail: delivered.length
      ? delivered.join("; ")
      : again.length
        ? `Hear whether she brought these up again unasked: ${again.join(", ")}`
        : "No result reached the owner twice",
  });

  add(
    "unsaid-kept-in-chat",
    [],
    jobs
      .filter((job) => isUnsaid(job) && writtenOf(job) === "nothing")
      .map((job) => `${job.id}: she did not say it aloud and the chat does not show it`),
    "The chat shows everything she left unsaid",
  );

  const running = new Map<string, { from: number; to: number }>();
  for (const { type, at, taskId } of ledger) {
    if (!taskId) continue;
    if (type === "TaskAccepted") running.set(taskId, { from: at, to: Infinity });
    else if (/^Task(Completed|Failed|Cancelled)$/.test(type) && running.has(taskId))
      running.get(taskId)!.to = at;
  }
  const during = (who: SpokenLine["who"]) =>
    spoken.filter(
      (line) =>
        line.who === who &&
        [...running.values()].some(({ from, to }) => line.at > from && line.at < to),
    ).length;
  const [owner, assistant] = [during("owner"), during("assistant")];
  // A task that held one request may be the one called off. Losing that one wrongly fails its own job.
  const held = new Set(additions.map(({ taskId }) => taskId));
  const stopped = ledger.filter(
    ({ type, taskId }) => type === "TaskCancelled" && taskId && held.has(taskId),
  ).length;
  checks.push({
    id: "background-work-during-talk",
    status: stopped
      ? "fail"
      : additions.length >= 2 && owner >= 2 && assistant >= 1
        ? "pass"
        : "unverified",
    detail: stopped
      ? `Running work was cancelled as a whole ${stopped} time(s), although one job was dropped`
      : `${additions.length} request(s) put on running work. While work ran, the owner spoke ${owner} time(s) and she ${assistant}`,
  });
  return checks;
}

/**
 * The saved reminders that will still ring, at the owner's own clock time. Calling one off or pausing
 * it keeps its row without a next time. Those of a call are hours ahead, so none has rung yet.
 */
export function standingReminders(rows: readonly Record<string, unknown>[], zone: string) {
  return rows.flatMap((row) =>
    row.next_due_at === null
      ? []
      : {
          title: String(row.title),
          at: new Date(Number(row.next_due_at)).toLocaleTimeString("en-GB", {
            timeZone: zone,
            hour: "2-digit",
            minute: "2-digit",
          }),
        },
  );
}

/** Where each job's outcome can be found after the call. */
export function placement({ jobs, claims, chat }: Pick<JobFacts, "jobs" | "claims" | "chat">) {
  return jobs.map(({ id, end }) => {
    const claim = claims.find(({ job }) => job === id)!;
    const messages = claim.messages.flatMap((number) => chat[number - 1] ?? []);
    const held = (inCard: boolean) =>
      messages.filter((message) => message.inCard === inCard).map(({ text }) => text);
    return {
      job: id,
      end,
      saidAloud: claim.aloud,
      inChat: held(false),
      onlyInCard: held(true),
    };
  });
}
