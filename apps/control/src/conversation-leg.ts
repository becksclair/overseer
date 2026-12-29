import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import { resolvePersonaVoice, type PersonaSnapshot } from "@overseer/personas";
import type { ConversationLeg, VoiceSettings } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import { isShownLeg } from "./main-conversation.ts";

type Candidate = {
  sessionId: string;
  withheld: number;
  personaId: string;
  personaHash: string;
  /** 2 while something runs in the leg, 1 while something only waits its turn there. */
  work: 0 | 1 | 2;
};

const HAS_QUEUED_WORK = (leg: string) => `EXISTS (
  SELECT 1 FROM task_dispatches WHERE session_id = ${leg}.session_id AND state = 'queued')`;
/** What the owner did to a request that waits its turn waits with it. */
const IS_OF_QUEUED = (work: string) => `EXISTS (
  SELECT 1 FROM task_dispatches queued WHERE queued.session_id = ${work}.session_id
    AND queued.task_id = ${work}.task_id AND queued.state = 'queued')`;

/**
 * What runs in a leg and would be left behind. A callback that waits for the end of its request
 * says nothing about that request, which can still be queued. Two things do not count, since
 * nothing ever ends them: a callback that may have been delivered, and a coding thread that has its
 * instructions, because the ledger does not say whether it still works on them.
 */
const HAS_ACTIVE_WORK = (leg: string) => `(
  EXISTS (SELECT 1 FROM task_dispatches WHERE session_id = ${leg}.session_id
    AND state IN ('pending', 'dispatching', 'active', 'indeterminate'))
  OR EXISTS (SELECT 1 FROM operator_actions action WHERE action.session_id = ${leg}.session_id
    AND action.state IN ('pending', 'dispatching', 'indeterminate')
    AND NOT ${IS_OF_QUEUED("action")})
  OR EXISTS (SELECT 1 FROM delegation_steers steer WHERE steer.session_id = ${leg}.session_id
    AND steer.state IN ('pending', 'dispatching') AND NOT ${IS_OF_QUEUED("steer")})
  OR EXISTS (SELECT 1 FROM coordinator_worker_tasks WHERE session_id = ${leg}.session_id
    AND state = 'active')
  OR EXISTS (SELECT 1 FROM coding_worker_jobs WHERE session_id = ${leg}.session_id
    AND (state IN ('launching', 'cancelling') OR (send_id IS NOT NULL AND delivery_unknown = 0)))
  OR EXISTS (SELECT 1 FROM brain_subagents WHERE voice_session_id = ${leg}.session_id
    AND status = 'running'))`;

/** When a leg last connected, by a clock that `connectionTime` never lets go back. */
const CONNECTED_AT = (session: string, which = "TRUE") => `COALESCE((
  SELECT created_at FROM session_events ready
  WHERE ready.session_id = ${session}.session_id AND ready.event_type = 'SessionReady' AND ${which}
  ORDER BY ready.sequence DESC LIMIT 1
), ${session}.created_at)`;
/** A visit goes on with a leg only if the owner said or wrote something there after it began. */
const GOES_ON = `(ready.envelope_json ->> '$.payload.visit' IS NULL OR EXISTS (
  SELECT 1 FROM session_events said WHERE said.session_id = ready.session_id
    AND said.sequence > ready.sequence AND (said.event_type = 'UserTurnFinal'
      OR (said.event_type = 'TaskAccepted'
        AND said.envelope_json ->> '$.payload.submission' IS NOT NULL))))`;

/**
 * The time to record for a connection. It is later than that of each other leg of the device, also
 * once the clock was set back, so that these times tell which leg connected last.
 */
export function connectionTime(database: Database, sessionId: string, now = Date.now()): string {
  const { last } = database
    .query<{ last: string | null }, [string]>(`
      SELECT max(${CONNECTED_AT("s")}) AS last FROM sessions own
      JOIN sessions s ON s.android_device_id IS own.android_device_id
      JOIN conversation_legs leg ON leg.session_id = s.session_id
      WHERE own.session_id = ?
    `)
    .get(sessionId)!;
  return new Date(Math.max(now, last ? Date.parse(last) + 1 : 0)).toISOString();
}

export type BrainSelection = (settings: VoiceSettings) => OperatorModelSelection;

/** What a leg keeps from its beginning, besides the model of its Brain. */
const frozen = (settings: VoiceSettings, persona: PersonaSnapshot) => {
  const { realtime, operator } = settings;
  const { provider, model, voice, speech_eagerness } = realtime;
  return JSON.stringify([
    provider,
    model,
    // One that was never chosen is the persona's own.
    resolvePersonaVoice(persona, provider, voice, { fallbackToDefault: true }),
    speech_eagerness,
    operator.runtime_mode,
    operator.settle_on_hangup,
  ]);
};

/**
 * The leg that a device goes on with. The owner has one conversation, so no client asks them to
 * begin or pick one: a leg only ends where its persona or voice no longer is the one that they
 * chose, or its Brain model if threads do not follow that. Nothing is written. A leg that has yet to
 * begin has an ID that follows from what is there, so it is the same one until it exists, for two
 * requests at once and after a restart.
 */
export function chooseLeg(
  ledger: Ledger,
  deviceId: string | undefined,
  {
    brainSelection,
    followsSettings = false,
    hasLiveCall,
  }: {
    brainSelection: BrainSelection;
    /** Whether the owner's threads take over the model that Settings has now. */
    followsSettings?: boolean;
    /** Also while the call is still being connected or given a result, or its media may recover. */
    hasLiveCall: (sessionId: string) => boolean;
  },
): Omit<ConversationLeg, "afterSequence"> {
  const { database } = ledger;
  const { settings } = ledger.defaultSettings();
  const provider = settings.realtime.provider;
  const legs = database
    .query<Candidate, [string, string | null, string]>(`
      SELECT leg.session_id AS sessionId, leg.withheld, p.persona_id AS personaId,
        p.package_hash AS personaHash,
        CASE WHEN ${HAS_ACTIVE_WORK("leg")} THEN 2 WHEN ${HAS_QUEUED_WORK("leg")} THEN 1 ELSE 0 END
          AS work
      FROM conversation_legs leg
      JOIN sessions s ON s.session_id = leg.session_id
      JOIN session_persona_snapshots p ON p.session_id = leg.session_id
      JOIN operator_thread_bindings b ON b.voice_session_id = leg.session_id AND b.lane = 'work'
        AND b.status = 'active'
      WHERE leg.conversation_id = ? AND s.android_device_id IS ? AND s.provider = ?
        AND ${isShownLeg("leg")}
        AND leg.session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
      ORDER BY ${CONNECTED_AT("s", GOES_ON)} DESC, leg.rowid DESC
    `)
    .all(ledger.conversation.id ?? "", deviceId ?? null, provider);
  const resume = ({ sessionId }: Candidate) => ({ sessionId, provider, mode: "resume" as const });

  // One that only waits for the owner's answer gets it from any leg.
  const waiting = new Set(ledger.waitingForAnswer().map(({ taskId }) => taskId));
  const hasTurn = ({ sessionId, work }: Candidate) =>
    work === 1 &&
    ledger
      .queuedTaskDispatches()
      .some((task) => task.sessionId === sessionId && !waiting.has(task.taskId));
  // Another leg must not take the owner away from a call or a request that still runs.
  const busy =
    legs.find(({ sessionId }) => hasLiveCall(sessionId)) ??
    legs.find(({ work }) => work === 2) ??
    legs.find(hasTurn);
  if (busy) return resume(busy);

  const persona = ledger.personaPackage(settings.persona_id);
  const brain = brainSelection(settings);
  const wanted = frozen(settings, persona);
  const isChosen = ({ instanceId, model }: { instanceId: string; model: string }) =>
    instanceId === brain.instanceId && model === brain.model;
  const fits = ({ sessionId, withheld, personaId, personaHash }: Candidate) => {
    // One opened secret would keep all that follows in this leg out of memory and the other legs.
    if (withheld || personaId !== persona.id || personaHash !== persona.hashes.package)
      return false;
    const { desired } = ledger.sessionSettings(sessionId);
    if (frozen(desired, persona) !== wanted) return false;
    if (followsSettings) return true;
    const thread = ledger.operatorBinding(sessionId);
    return (
      isChosen(brainSelection(desired)) &&
      (!thread || isChosen({ instanceId: thread.providerId, model: thread.modelId }))
    );
  };
  const fitting = legs.find(fits);
  if (fitting) return resume(fitting);

  return { sessionId: nextSessionId(ledger, deviceId), provider, mode: "start" };
}

/** The first ID of this device that no session has or had. */
function nextSessionId(ledger: Ledger, deviceId: string | undefined): string {
  const isTaken = ledger.database.query(`
    SELECT 1 WHERE EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1) OR EXISTS (
      SELECT 1 FROM deletion_tombstones WHERE scope = 'session' AND target_session_id = ?1)
  `);
  const { generation } = ledger.database
    .query<{ generation: number }, []>(
      "SELECT history_generation AS generation FROM authority_state WHERE singleton = 1",
    )
    .get()!;
  for (let count = 0; ; count++) {
    // After everything was deleted, no ID from before comes back.
    const seed = JSON.stringify([ledger.conversation.id, generation, deviceId ?? null, count]);
    const hex = createHash("sha256").update(seed).digest("hex");
    const id = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      `8${hex.slice(13, 16)}`,
      `a${hex.slice(17, 20)}`,
      hex.slice(20, 32),
    ].join("-");
    if (!isTaken.get(id)) return id;
  }
}
