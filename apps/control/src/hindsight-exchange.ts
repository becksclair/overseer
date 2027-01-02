import { joinSources } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import { goesOnStill } from "./operator-lanes.ts";
import { isMemorable, isWithheldFromMemory, mayUsePrivateMemory } from "./private-memory.ts";
import {
  hindsightDigest,
  hindsightRequestId,
  type HindsightReceipts,
} from "./hindsight-receipts.ts";
import type { Claim } from "./hindsight-recall.ts";

type Anchor = { claim: Claim; documents: string[] };
type Saved = { sessionId: string; threadGeneration: number; document: string; request: string };
type Row = { sequence: number; role: string; at: string; current: number };

/** A ranked result may be the answer just before the owner changed something.
 * Carry the rest of that exchange and the following exchange together. The
 * reader decides whether they change the claim. Only link actual saved turns. */
export function includeExchange(
  ledger: Ledger,
  receipts: HindsightReceipts,
  anchors: Anchor[],
  commandId?: string,
) {
  const { database, brainTranscripts } = ledger;
  const wanted = new Set(anchors.flatMap((a) => a.documents));
  const repeated = new Set<Claim>();
  if (!wanted.size) return repeated;
  const destination = receipts.captureDestination();
  const saved = database
    .query<Saved, [string, string | null]>(`
    SELECT session_id sessionId, thread_generation threadGeneration, document_id document, request_id request
    FROM hindsight_retain_receipts
    WHERE document_id IN (SELECT value FROM json_each(?))
      AND destination = ? AND status = 'completed' AND origin = 'capture'
  `)
    .all(JSON.stringify([...wanted]), destination);

  const groups = new Map<string, { entries: Row[]; indices: Map<string, number> }>();
  const linked = new Map<string, Claim[]>();
  const current = new Set<string>();
  for (const { sessionId, threadGeneration, request, document } of saved) {
    const scope = { sessionId, threadGeneration };
    const key = JSON.stringify(scope);
    let group = groups.get(key);
    if (!group) {
      if (
        !goesOnStill(database, sessionId, threadGeneration) ||
        !mayUsePrivateMemory(ledger, sessionId) ||
        isWithheldFromMemory(ledger, scope)
      )
        continue;
      const entries = database
        .query<Row, [string | null, string, number]>(`
        SELECT sequence, capture_role role, committed_at at,
          EXISTS (SELECT 1 FROM json_each(payload, '$.requests') WHERE value = ?) current
        FROM brain_transcript_entries
        WHERE voice_session_id = ? AND thread_generation = ? AND capture_role IS NOT NULL
        ORDER BY sequence
      `)
        .all(commandId ?? null, sessionId, threadGeneration);
      const indices = new Map(
        entries.map(({ sequence }, i) => [
          hindsightRequestId(scope, "capture", String(sequence)),
          i,
        ]),
      );
      group = { entries, indices };
      groups.set(key, group);
    }
    const { entries, indices } = group;
    const index = indices.get(request);
    if (index === undefined) continue;
    const anchor = entries[index]!;
    if (anchor.current && anchor.role === "user") current.add(document);
    const later: Claim[] = [];
    let nextOwner = false;
    for (let i = index + 1; i < entries.length; i++) {
      const row = entries[i]!;
      if (row.current || (row.role === "user" && nextOwner)) break;
      if (row.role === "user") nextOwner = true;
      const turn = brainTranscripts.readPage(
        { voiceSessionId: sessionId, threadGeneration },
        row.sequence - 1,
        1,
      )[0]?.capture;
      if (!turn || !isMemorable(turn)) break;
      const receipt = receipts.find(hindsightRequestId(scope, "capture", String(row.sequence)));
      if (
        receipt?.status !== "completed" ||
        receipt.destination !== destination ||
        receipt.contentDigest !== hindsightDigest(turn.text)
      )
        break;
      later.push({
        sourceRole: turn.role,
        eventTime: row.at,
        text: turn.text,
        sources: turn.sources,
      });
    }
    if (later.length) linked.set(document, later);
  }
  for (const { claim, documents } of anchors) {
    if (documents.length && documents.every((d) => current.has(d))) repeated.add(claim);
    const turns = documents.flatMap((d) => linked.get(d) ?? []);
    const later = [...new Map(turns.map((t) => [JSON.stringify(t), t])).values()].toSorted((a, b) =>
      a.eventTime!.localeCompare(b.eventTime!),
    );
    if (!later.length) continue;
    claim.context = [
      claim.context,
      "Later in the conversation (check for changes):",
      ...later.map(({ sourceRole, eventTime, text }) =>
        JSON.stringify({ sourceRole, eventTime, text }),
      ),
    ]
      .filter(Boolean)
      .join("\n");
    const sources = joinSources([claim.sources ?? [], ...later.map((t) => t.sources ?? [])]);
    if (Array.isArray(sources) && sources.length) claim.sources = sources;
  }
  return repeated;
}
