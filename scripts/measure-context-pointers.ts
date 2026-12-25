/**
 * Times what a call waits for: listing pointers, the automatic peek and the end of a turn. The
 * ledger is temporary and its content invented. Compare two revisions on the same idle machine:
 *
 *   bun scripts/measure-context-pointers.ts [legs] [rounds]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brainThreadId } from "../apps/control/src/brain-transcript-store.ts";
import { fastPeekPointers } from "../apps/control/src/context-pointer-peek.ts";
import { brainPointerIndex } from "../apps/control/src/context-pointer-sources.ts";
import { renderLivePointerIndex } from "../apps/control/src/context-pointers.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { append, saveCall, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { linkWork } from "../apps/control/src/main-conversation.ts";

const [legs = 400, rounds = 400] = process.argv.slice(2).map(Number);
const TOPICS = ["bicycle", "harbour", "greenhouse", "violin", "ceramics", "observatory", "ferry"];
const topicOf = (index: number) => `${TOPICS[index % TOPICS.length]} ${Math.floor(index / 7)}`;

const directory = mkdtempSync(join(tmpdir(), "overseer-measure-"));
const ledger = new Ledger(join(directory, "ledger.sqlite"));
const rows: { path: string; "median ms": string; "p95 ms": string }[] = [];

function measure(path: string, run: (round: number) => unknown) {
  for (let round = 0; round < 30; round += 1) run(-1 - round);
  const times = Array.from({ length: rounds }, (_, round) => {
    const startedAt = performance.now();
    run(round);
    return performance.now() - startedAt;
  }).toSorted((a, b) => a - b);
  const at = (share: number) => times[Math.floor(times.length * share)]!.toFixed(3);
  rows.push({ path, "median ms": at(0.5), "p95 ms": at(0.95) });
}

try {
  const now = Date.now();
  ledger.database.transaction(() => {
    for (let leg = 0; leg < legs; leg += 1) {
      const sessionId = `leg-${leg}`;
      startSession(ledger, sessionId);
      for (let call = 0; call < 5; call += 1)
        saveCall(ledger, sessionId, topicOf(leg * 5 + call), {
          trusted: call % 2 === 0,
          at: new Date(now - (leg * 5 + call) * 60_000).toISOString(),
        });
    }
  })();
  const viewer = "leg-0";
  const threadId = brainThreadId(viewer, ledger.operatorGeneration(viewer)!.threadGeneration);
  const index = brainPointerIndex(ledger, threadId, () => true);
  const { contextPointers, brainTranscripts } = ledger;

  measure("List pointers for a call", () => {
    const listed = contextPointers.listPointers(viewer);
    const { snapshot } = renderLivePointerIndex(listed, { viewerSessionId: viewer });
    contextPointers.tellableIds(
      viewer,
      listed.filter(({ pointerId }) => snapshot.entries.has(pointerId)),
    );
  });
  measure("List pointers for the Brain", () => {
    index.reset();
    index.consume();
  });
  measure("Automatic peek", (round) =>
    fastPeekPointers({
      store: contextPointers,
      parentSessionId: viewer,
      utterance: `What did we decide about the ${topicOf(Math.abs(round))}?`,
      recentTurns: ["We were looking at the plans for next spring."],
    }),
  );
  measure("Save a spoken turn", (round) =>
    append(ledger, viewer, {
      type: "AssistantTurnFinal",
      payload: { turnId: `turn-${round}`, text: "The ferry leaves at nine, so breakfast first." },
    }),
  );
  measure("Save a Brain answer", (round) =>
    brainTranscripts.transcripts.commit(threadId, {
      kind: "message",
      payload: JSON.stringify({ message: { role: "assistant", content: [`Answer ${round}`] } }),
      capture: { role: "assistant", text: `Answer ${round}`, sources: [] },
    }),
  );
  measure("Save the recap of a call", (round) => {
    const refId = `measured-${round}`;
    linkWork(
      ledger.database,
      { sessionId: viewer, kind: "episode", refId },
      Array.from({ length: 40 }, (_, turn) => `turn-${round}-${turn}`),
    );
    contextPointers.upsertPointer({
      parentSessionId: viewer,
      kind: "episode",
      refId,
      title: topicOf(Math.abs(round)),
      summary: "They compared two dates and chose the second.",
      state: "completed",
    });
  });

  console.table(rows);
} finally {
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
}
