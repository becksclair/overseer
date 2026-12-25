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
  hasOpenWork: number;
};

/**
 * What runs or waits in a leg and would be left behind. Two things do not count, since nothing ever
 * ends them: a callback whose delivery stays uncertain, and a coding thread that has its
 * instructions, because the ledger does not say whether it still works on them.
 */
const HAS_OPEN_WORK = (leg: string) => `(
  EXISTS (SELECT 1 FROM task_dispatches WHERE session_id = ${leg}.session_id
    AND state IN ('queued', 'pending', 'dispatching', 'active', 'indeterminate'))
  OR EXISTS (SELECT 1 FROM operator_actions WHERE session_id = ${leg}.session_id
    AND state IN ('pending', 'dispatching', 'indeterminate'))
  OR EXISTS (SELECT 1 FROM delegation_steers WHERE session_id = ${leg}.session_id
    AND state IN ('pending', 'dispatching'))
  OR EXISTS (SELECT 1 FROM delegations WHERE session_id = ${leg}.session_id
    AND callback_state IN ('waiting_terminal', 'sending'))
  OR EXISTS (SELECT 1 FROM coordinator_worker_tasks WHERE session_id = ${leg}.session_id
    AND state = 'active')
  OR EXISTS (SELECT 1 FROM coding_worker_jobs WHERE session_id = ${leg}.session_id
    AND (state IN ('launching', 'cancelling') OR (send_id IS NOT NULL AND delivery_unknown = 0)))
  OR EXISTS (SELECT 1 FROM brain_subagents WHERE voice_session_id = ${leg}.session_id
    AND status = 'running'))`;

export type BrainSelection = (settings: VoiceSettings) => OperatorModelSelection;

/** What a leg keeps from its beginning. How fast or thoroughly the Brain works can change in it. */
const frozen = (
  settings: VoiceSettings,
  persona: PersonaSnapshot,
  brainSelection: BrainSelection,
) => {
  const { realtime, operator } = settings;
  const { provider, model, voice, speech_eagerness } = realtime;
  const brain = brainSelection(settings);
  return JSON.stringify([
    provider,
    model,
    // One that was never chosen is the persona's own.
    resolvePersonaVoice(persona, provider, voice, { fallbackToDefault: true }),
    speech_eagerness,
    operator.runtime_mode,
    operator.settle_on_hangup,
    brain.instanceId,
    brain.model,
  ]);
};

/**
 * The leg that a device goes on with. The owner has one conversation, so no client asks them to
 * begin or pick one: a leg only ends where its persona, voice or Brain no longer is the one that
 * they chose. Nothing is written. A leg that has yet to begin has an ID that follows from what is
 * there, so it is the same one until it exists, for two requests at once and after a restart.
 */
export function chooseLeg(
  ledger: Ledger,
  deviceId: string | undefined,
  brainSelection: BrainSelection,
): Omit<ConversationLeg, "afterSequence"> {
  const { database } = ledger;
  const { settings } = ledger.defaultSettings();
  const provider = settings.realtime.provider;
  const legs = database
    .query<Candidate, [string, string | null, string]>(`
      SELECT leg.session_id AS sessionId, leg.withheld, p.persona_id AS personaId,
        p.package_hash AS personaHash, ${HAS_OPEN_WORK("leg")} AS hasOpenWork
      FROM conversation_legs leg
      JOIN sessions s ON s.session_id = leg.session_id
      JOIN session_persona_snapshots p ON p.session_id = leg.session_id
      JOIN operator_thread_bindings b ON b.voice_session_id = leg.session_id AND b.status = 'active'
      WHERE leg.conversation_id = ? AND s.android_device_id IS ? AND s.provider = ?
        AND ${isShownLeg("leg")}
        AND leg.session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
      ORDER BY COALESCE((
        SELECT created_at FROM session_events ready
        WHERE ready.session_id = leg.session_id AND ready.event_type = 'SessionReady'
        ORDER BY ready.sequence DESC LIMIT 1
      ), s.created_at) DESC, leg.rowid DESC
    `)
    .all(ledger.conversation.id ?? "", deviceId ?? null, provider);
  const resume = ({ sessionId }: Candidate) => ({ sessionId, provider, mode: "resume" as const });

  // Another leg must not take the owner away from a call or a request that still runs.
  const busy = legs.find((leg) => leg.hasOpenWork || ledger.liveCallId(leg.sessionId));
  if (busy) return resume(busy);

  const persona = ledger.personaPackage(settings.persona_id);
  const brain = brainSelection(settings);
  const wanted = frozen(settings, persona, brainSelection);
  const fits = ({ sessionId, withheld, personaId, personaHash }: Candidate) => {
    // One opened secret would keep all that follows in this leg out of memory and the other legs.
    if (withheld || personaId !== persona.id || personaHash !== persona.hashes.package)
      return false;
    const { desired } = ledger.sessionSettings(sessionId);
    if (frozen(desired, persona, brainSelection) !== wanted) return false;
    const thread = ledger.operatorBinding(sessionId);
    return !thread || (thread.providerId === brain.instanceId && thread.modelId === brain.model);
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
