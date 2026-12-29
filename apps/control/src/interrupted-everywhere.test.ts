/** A daemon that stops after any single commit of a run with two additions and a withdrawal. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { areNamed } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { captured, connect, daemonParts, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import {
  ADDITION,
  cancel,
  endings,
  FIRST,
  isWithdrawn,
  runningTask,
  SESSION,
  states,
  SURPRISE,
  taskIdOf,
} from "./interrupted-task-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { reset as resetSource } from "./main-conversation-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { recordedSources } from "./source-labels.ts";
import { everyCommit } from "./test-support.ts";

const { additionUnconfirmed, firstPartWithdrawn } = controlPrompts("en");
const SECOND = "And feed the cat";
const NEXT = "What is the capital of Peru";

useBrainDaemon();

/** A message of its own. The next request also names a job that ended without an answer. */
const asMessage = (text: string) => `"text":"${text}"`;
const count = (text: string, part: string) => text.split(part).length - 1;

/**
 * Starts a daemon on the copy, asks for something new, and checks what came of the task. Returns
 * what another stop during the recovery would have left, if `isAgain` asks for that.
 */
async function restart(copy: Uint8Array, isAgain: boolean): Promise<Uint8Array[]> {
  const { directory, fixture, openLedger, start } = await daemonParts();
  const path = join(directory, "copy.sqlite");
  await Bun.write(path, copy);
  const ledger = openLedger("brain", path);
  const open = states(ledger).length;
  const commits = isAgain ? everyCommit(ledger.database) : undefined;
  const { runtime } = await start(ledger);
  if (commits) await until(() => endings(ledger).length === open);
  commits?.stop();
  const owner = await connect(runtime.port!, SESSION);
  try {
    owner.send(task(SESSION, owner.epoch, "next", NEXT));
    await until(() => endings(ledger).length === open + 1);
    expect(owner.errors).toEqual([]);
    expect(endings(ledger).at(-1)).toMatchObject({
      type: "TaskCompleted",
      payload: { summary: `Echo: ${NEXT}` },
    });
    if (open) {
      check(ledger);
      checkSources(ledger, fixture.requests);
    }
    return commits?.copies ?? [];
  } finally {
    owner.close();
    await runtime.close();
    ledger.close();
  }
}

/** Restarts from each copy, a few at a time, and names those that did not end well. */
async function restartAll(copies: Uint8Array[], isAgain: boolean) {
  const later: Uint8Array[] = [];
  const failures: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < copies.length) {
        const index = next++;
        try {
          later.push(...(await restart(copies[index]!, isAgain)));
        } catch (error) {
          failures.push(`commit ${index} of ${copies.length}: ${error}`);
        }
      }
    }),
  );
  expect(failures).toEqual([]);
  return later;
}

function check(ledger: Ledger) {
  const [ended] = endings(ledger);
  const text = JSON.stringify(ended!.payload).replaceAll(String.raw`\n`, "\n");
  const isCancelled = ledger.taskCancelRequested(SESSION, taskIdOf(ledger));
  const admissions = ledger.database
    .query<{ payload: string }, []>(
      "SELECT payload FROM brain_transcript_entries WHERE kind = 'admission' ORDER BY rowid",
    )
    .all()
    .map(({ payload }) => payload);
  const admitted = (prompt: string) =>
    admissions.filter((one) => one.includes(asMessage(prompt))).length;
  const retries = admissions.filter((one) => /"commandId":"[^"]*:retry"/.test(one)).length;

  // Nothing runs twice, and nothing that was withdrawn is tried again.
  for (const prompt of [FIRST, ADDITION, SECOND]) expect(admitted(prompt)).toBeLessThan(2);
  expect(retries).toBeLessThan(isWithdrawn(ledger) ? 1 : 2);

  const additions = ledger.delegationSteers();
  expect(additions.filter(({ state }) => !["completed", "failed"].includes(state))).toEqual([]);
  if (isCancelled && ended!.type === "TaskCancelled") return;

  // Whatever the owner added was taken up, or she hears once that it may not have been.
  const isLost = additions.some(({ instruction }) => admitted(instruction) === 0);
  expect(count(text, additionUnconfirmed)).toBe(isLost ? 1 : 0);
  if (isWithdrawn(ledger) && additions.some(({ instruction }) => admitted(instruction)))
    expect(count(text, firstPartWithdrawn)).toBe(1);

  if (ended!.type !== "TaskCompleted") return;
  const events = ledger.replay(SESSION, 0).events.filter(({ taskId }) => taskId === ended!.taskId);
  // Where the failure was recorded that was tried again.
  const retriedAt = events.findIndex(
    (event) => event.type === "TaskProgress" && event.eventId.endsWith(":failed"),
  );
  const replies = events.flatMap((event, index) =>
    event.type === "AssistantTurnFinal" ? [{ reply: event.payload.text, index }] : [],
  );
  expect(new Set(replies.map(({ reply }) => reply)).size).toBe(replies.length);
  // A retry answers the whole request again, so only what was said before it may be left out.
  for (const { reply, index } of replies)
    if (index < retriedAt) expect(count(text, reply)).toBeLessThan(2);
    else expect(count(text, reply)).toBe(1);
}

/**
 * What the task read keeps its label. It is in the context in full for as long as the task goes on,
 * and after that until an answer was given from it.
 */
function checkSources(
  ledger: Ledger,
  requests: readonly { lastUserText?: string; toolOutputs: readonly string[] }[],
) {
  const [ended] = endings(ledger);
  const replies = ledger
    .replay(SESSION, 0)
    .events.filter(({ taskId, type }) => taskId === ended!.taskId && type === "AssistantTurnFinal");
  const transcript = ledger.brainTranscripts.transcripts.load(`${SESSION}/1`);
  const records = JSON.stringify(transcript);
  // By the label of what was read. The word alone can also stand in what a turn is told. The records
  // hold JSON inside JSON.
  const plain = records.replaceAll("\\", "");
  const hasReadCalendar = plain.includes('"kind":"calendar"');
  // The label also outlives the text that was withdrawn. A notice of the daemon's own adds none.
  if (replies.length) {
    const sources = recordedSources(ledger.database, SESSION, ended!.taskId!);
    expect(areNamed(sources) ? sources.map(({ kind }) => kind) : sources).toEqual(
      hasReadCalendar ? ["calendar", "session"] : [],
    );
  }
  const by = (speaker: string) =>
    captured(ledger, SESSION).flatMap(({ role, text }) => (role === speaker ? [text] : []));
  const [kept, said] = [by("assistant"), by("user")];
  for (const texts of [kept, said]) expect(new Set(texts).size).toBe(texts.length);
  // Memory has everything the owner said that the Brain took up, and nothing that the daemon wrote.
  const admitted = [FIRST, ADDITION, SECOND, NEXT].filter((text) =>
    plain.includes(asMessage(text)),
  );
  expect(admitted).toEqual(expect.arrayContaining(said));
  if (!ledger.taskCancelRequested(SESSION, taskIdOf(ledger)))
    expect(said.toSorted()).toEqual(admitted.toSorted());

  if (!records.includes(SURPRISE)) return;
  const messages = transcript.flatMap(({ kind, payload }) =>
    kind === "message" ? [JSON.parse(payload).message] : [],
  );
  const readAt = messages.findIndex(({ role }) => role === "toolResult");
  const nextAt = messages.findIndex((message) => JSON.stringify(message).includes(NEXT));
  const isAnswered = messages
    .slice(readAt, nextAt)
    .some(({ role, stopReason }) => role === "assistant" && stopReason === "stop");
  for (const { lastUserText, toolOutputs } of requests) {
    if (toolOutputs.length === 0) continue;
    const isStub = lastUserText === NEXT && isAnswered;
    expect(toolOutputs.some((output) => output.includes(SURPRISE))).toBe(!isStub);
    expect(toolOutputs.some((output) => output.includes('"ptr_tool_'))).toBe(isStub);
  }
}

/** The ledger after each commit of a run with two additions, a withdrawal and maybe a Cancel. */
async function everyStop(cancels: boolean): Promise<Uint8Array[]> {
  const sending = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const continued: (string | undefined)[] = [];
  let commits: ReturnType<typeof everyCommit>;
  const running = await runningTask({
    beforeFirst: (ledger) => (commits = everyCommit(ledger.database)),
    async sendAddition(text, context) {
      continued.push(context?.continues);
      if (text !== SECOND) return;
      sending.resolve();
      await held.promise;
    },
  });
  const { ledger, fixture, owner } = running;
  await running.add();
  const adding = running.add(SECOND);
  await sending.promise;
  resetSource(ledger, "source");
  await until(() => isWithdrawn(ledger));
  // The first addition runs now. Its answer goes through, and the next one waits.
  await until(() => fixture.requests.some(({ lastUserText }) => lastUserText === ADDITION));
  fixture.resume();
  fixture.pause();
  held.resolve();
  await adding;
  await fixture.paused();
  if (cancels) owner.send(cancel(owner.epoch, taskIdOf(ledger)));
  fixture.resume();
  await until(() => endings(ledger).length === 1 && !ledger.operatorSettling());
  commits!.stop();
  // Each addition goes on with the first request, so what that one read is still there.
  const [first] = ledger.database
    .query<{ command_id: string }, []>("SELECT command_id FROM task_dispatches")
    .all();
  expect(continued).toEqual([first!.command_id, first!.command_id]);
  await running.close();
  return commits!.copies;
}

/** Hundreds of daemons start here. In parts, a machine under load has a time limit for each. */
const PARTS = [1, 2, 3, 4, 5];

describe.each([
  ["nothing more", false],
  ["a Cancel", true],
] as const)("a run with two additions, a withdrawal and %s", (_name, cancels) => {
  let stops: Promise<Uint8Array[]> | undefined;

  test.each(PARTS)(
    `goes on after a stop at any commit, and another at any commit of the recovery (%i of ${PARTS.length})`,
    async (part) => {
      const copies = await (stops ??= everyStop(cancels));
      const later = await restartAll(
        copies.filter((_, index) => index % PARTS.length === part - 1),
        true,
      );
      await restartAll(later, false);
    },
  );
});
