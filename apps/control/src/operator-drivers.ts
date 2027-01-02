import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  ANTHROPIC_PROVIDER,
  AnthropicChildManager,
  anthropicAmbientSettings,
  BRAIN_PROVIDER,
  brainCatalog,
  claudeBrainCatalog,
  claudeKeyProblem,
  FOREGROUND_PROVIDER,
  foregroundCatalog,
  isClaudeBrainModel,
  isForegroundModel,
  BrainOperatorManager,
  type BrainOperatorOptions,
  type BrainDiagnostic,
  type BrainTranscripts,
  type BrainUsageEvent,
  OllamaCloudChildManager,
  ollamaCloudAmbientSettings,
} from "@overseer/brain-operator";
import {
  chosenBrain,
  chosenBrainSpeed,
  chosenChat,
  chosenChatEffort,
  resolveBrainEffort,
  type BrainCapabilities,
  type BrainChoice,
  type ChatUse,
  type OperatorModelChoice,
  type OperatorSettings,
  type UnconnectedModel,
  type VoiceLocale,
} from "@overseer/protocol";
import {
  CLAUDE_BRAIN_MODELS,
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_GLM_MODEL,
  type OperatorAvailability,
  OperatorBackendError,
  runEffortSchema,
  type OperatorCatalog,
  type OperatorContract,
  type OperatorDeletionResult,
  type AskedBy,
  type OperatorLane,
  type OperatorManagerContract,
  type OperatorModelSelection,
  type OperatorTarget,
  type OperatorThreadMode,
  type ProblemReportLaunch,
  type TrustTier,
} from "@overseer/operator-contract";
import {
  isPrivatePersona,
  kateOnCallPrompt,
  kateTextPrompt,
  personaLanguage,
  type PersonaSnapshot,
} from "@overseer/personas";
import { parseThreadId } from "./brain-transcript-store.ts";
import type { OwnerClock } from "./owner-clock.ts";
import { PROCEDURE_DISCOVERY_PROMPT } from "./learning/discovery.ts";
import { loadNodeReplSkillGuidance, OWN_NODE_REPL_GUIDANCE } from "./node-repl-worker.ts";
import { PHONE_WORK } from "./phone-call-rules.ts";

/** The driver a generation was created on, recorded as its binding's `agent`. */
export type OperatorDriver = "t3" | "brain";

/** The brain model new brain generations use unless `OVERSEER_BRAIN_MODEL` names another. */
export const DEFAULT_BRAIN_MODEL = "gpt-6.1-terra";

/**
 * What the chat begins with unless `OVERSEER_CHAT_MODEL` and `OVERSEER_CHAT_EFFORT` say otherwise. A
 * choice in Settings comes before both.
 */
export const DEFAULT_CHAT_MODEL = "claude-sonnet-5-6";
export const DEFAULT_CHAT_EFFORT = "medium";

/** Project id that marks brain targets. T3 project ids never contain a colon. */
export const BRAIN_PROJECT_ID = "overseer:brain";

export const BRAIN_SYSTEM_PROMPT = [
  "You are Overseer's operator brain. You receive tasks relayed from a voice conversation.",
  "Answer plainly and concisely; your reply is read back to the user.",
].join(" ");

const EDITABLE_TABLES = [
  "When presenting a structured list or table the user is likely to edit (such as a grocery list,",
  "budget, itinerary, or tracklist), you may format it inside a fenced ```editable-table block",
  "containing a single GFM Markdown table (optionally preceded by a title line) so the UI renders",
  "an inline editor they can submit back.",
].join(" ");

/** Follows the persona's operator projection in a session generation's system prompt. */
const BRAIN_OPERATOR_CONTRACT = [
  "Act only within the authority the user's request and the host's approval boundaries grant.",
  "The persona projection above informs your judgment, not your identity: never impersonate the",
  "voice persona, write dialogue in its voice, or claim to speak as it. Preserve the user's exact",
  "intent and source provenance, and distinguish confirmed evidence, inference, uncertainty and",
  "recommendation. Never invent or conceal tool results, changes, completion, cancellation or",
  "approvals. Report the result, and any step that failed or was skipped, exactly enough to be",
  "relayed faithfully.",
  EDITABLE_TABLES,
].join(" ");

/**
 * What her advice rests on, for the chat, the turns that events begin and the work of a call alike.
 * They all have the same lookups in sight (`OWNER_LOOKUPS`). Each request gets it as it is now. The
 * thread of a call's work keeps its first prompt, so there it comes beside that (`workGuidance`).
 */
const LOOK_BEFORE_ADVICE = [
  "What you advise, suggest or ask her rests on what you have looked up. A plan, an errand, a",
  "purchase or a problem she mentions often has a history: something may be booked, bought, sent or",
  "saved already, and you may have promised her something about it that is still open. So connect it",
  "with what you can reach before you give her a tip, also when she only mentions it beside another",
  "request. What the two of you said, your memory, her mail, calendar, messages, notes and the files",
  "on her phone each hold only a part, so an empty calendar does not mean that nothing is arranged.",
  "Look in several at once, together with what she asked for. Small talk and a request that is",
  "complete in itself need no look. She wants what it means for her, in your own words, and no",
  "account of where you looked. What you did not find, or could not read, is unknown and not absent,",
  "and worth a word only where she would rely on it. Ask when a missing decision really blocks the",
  "work.",
].join(" ");

/**
 * What belongs in the owner's calendar, on their phone or among their reminders goes there without
 * their asking, wherever she comes across it: in the chat, on a call or after an event. The scenes
 * of unasked help give their judge the same words.
 */
export const PUT_IN_PLACE = [
  "Her calendar, the files on her phone and her reminders are yours to keep right, without her",
  "asking. When you come across something of hers that belongs there and is settled, put it there",
  "yourself, so that she has it where she will look for it, with what she needs at that moment. Look",
  "first whether it is there already or still on its way there, in whatever words, and leave her with",
  "one and not two. What you put there, which says madeByYou, you also put right by yourself when it",
  "has moved or is off. Then half a sentence tells her what you did, beside what you were saying",
  "anyway, so that she can have it undone. Any other entry or reminder is hers, with what she wrote",
  "in it. When one of those no longer fits, tell her what has changed and offer to change it. Where",
  "it is still open whether, when or where, such as an invitation she has not answered or a day that",
  "somebody only suggested, ask or offer in one sentence instead, and add nothing yet.",
  "When timing matters, you can arrange to check the plan with objectives if available and tell",
  "her only if the plan is at risk.",
].join(" ");

const SHARED_GUIDANCE = `${LOOK_BEFORE_ADVICE}\n\n${PUT_IN_PLACE}`;

/** The same limits and honesty where Kate herself does the work: in the chat and on her own calls. */
const KATE_CONTRACT = [
  "You do the work yourself, with your own tools and the helpers you send. Act only within the",
  "authority that her request and the host's approval boundaries grant.",
  "Preserve her exact intent and where things come from, and keep confirmed evidence, inference,",
  "uncertainty and your own opinion distinct. Never invent or conceal tool results, changes,",
  "completion, cancellation or approvals. Something is done only once its result is in. What",
  "failed, was skipped or still waits for her yes comes before what went well. A caveat is said",
  "once, not with every answer. Code and whatever you write for other people are precise and",
  "professional, in a voice that suits their reader. What you tell her about your work is still you",
  "talking to her.",
  EDITABLE_TABLES,
].join(" ");

/** Static prompt keeping prefix cacheable while plugins change dynamically mid-session. */
export const pluginDiscoveryPrompt = (hasMemory: boolean) =>
  [
    // Only where `memory_recall` is offered can she look there.
    `External connectors and plugins can be installed, enabled, or OAuth-connected mid-session. Never assume an external device, coding threads/projects, media library, or music connector is unavailable without calling list_plugins first. That list shows what is connected, not what can be done for the owner. Without a connection made for something, people and businesses can still be reached by message or phone. ${hasMemory ? "How the owner deals with each of them is in long-term memory, where only you can look: a worker sees no more than their chats. " : ""}What you have not found is not known, which is a question for the owner and no reason to say that it cannot be done.`,
    "For a read, use your own tools directly, including list_connected_reads and read_connected_app when available. Delegate other connector work to a dedicated plugin subagent via spawn_agent (with plugins: [...] and, when known from list_plugins, skills: [...] to preload the matching skill on turn 0) and reuse active subagents via send_input; inspect subagent activity with read_agent when needed.",
    "For movement on a live Cam Kontrol feed, use the cam-kontrol plugin and its skill. Never move a separate camera to change a phone or ordinary webcam view. Ask the worker only for the adjustment, a stable-view confirmation and time remaining. The voice model sees the video separately. Hand back the confirmed framing immediately so it can answer the visual question. Do not report missing snapshots as missing video. Keep the inspection ID private. Reuse the worker for explicit restore. Without a follow-up the native camera restores after the idle timeout. Report that as scheduled until confirmed. Never renew a hold in a loop.",
    "When asked to show interactive choices, use live sources (nearby_places for nearby categories, preserving the returned titles and stable IDs), then have the Apparition plugin create a scene with stable item IDs. Use layout 'row' and omit verticalPosition for restaurant or text choices. Get its UUID and revision, never raw artwork. When apparition_host is available, use it to show or move the floating phone panel. Moving aside to expose a control is local placement only. Never delegate it, patch content, navigate, detach, or close the view. In the app on any device, include [[apparition:<uuid>]] on its own line for the inline view when there is no floating panel.",
    "For follow-ups, inspect the same scene. Match visible IDs and bounds at speech onset, and preserve intervening touch changes. Only select via interact on an explicit request. On an explicit request for a named screen, check targets then present the same UUID and current revision in overlay mode over the clock, movies or radio. Canvas is only for an explicitly requested full-screen clock takeover. Never fall back to canvas. Give the plugin agent one present attempt per caller request. On failure state the reason and stop. Never suggest an alternative mode, claim that full screen disconnects the phone or propose changing playback. Wait for an explicit new request. Keep the phone controller connected and selected. Report only proven results. A present response with delivery accepted means only that the request was sent. Say sent, never showing, visible or playing unless an independent display receipt verifies it. Treat delivery uncertain as unconfirmed. Never retry a stale action or infer permission for playback, navigation or other side effects.",
    "Scope subagent prompts to the output the task actually needs: for interactive checks or broad listings, ask for bounded summaries (counts plus active or recent items) instead of exhaustive raw dumps; keep full or specialized formats when the task warrants them (such as ambient intelligence or explicit exports).",
  ].join("\n");

let cachedNodeReplGuidance: string | undefined;
function nodeReplPromptBlock(): string {
  cachedNodeReplGuidance ??= `${OWN_NODE_REPL_GUIDANCE}\n\n${loadNodeReplSkillGuidance()}`;
  return cachedNodeReplGuidance;
}

/**
 * A session generation's system prompt. On the owner's calls with Kate, in either of her voices, it
 * is Kate herself who works, so that nothing is lost between her and her voice. On calls with other
 * people it is what that call asks of the work, and for Base the brain's own and the operator
 * projection frozen with the session, each with the brain's contract. Never the effective operator
 * prompt, which ends in another operator's contract. A snapshot whose projection is missing or does
 * not match its recorded hash is refused; the hash sits in the same row, so this catches damage, not
 * deliberate rewrites.
 */
export function brainForegroundPrompt(
  persona: PersonaSnapshot,
  rule?: string,
  offersProcedures = false,
  offersPlugins = false,
  offersNodeRepl = false,
  options?: {
    trustTier?: TrustTier;
    externalPhoneContext?: AskedBy["externalPhone"];
    /** Whether the session is offered `memory_recall`. */
    hasMemory?: boolean;
  },
): string {
  const operator: unknown = persona?.raw?.operator;
  if (
    persona?.schemaVersion !== 1 ||
    typeof operator !== "string" ||
    !operator.trim() ||
    createHash("sha256").update(operator, "utf8").digest("hex") !== persona?.hashes?.operator
  )
    throw new Error("The session's persona snapshot has no valid operator projection");
  if (options?.trustTier === "external_phone")
    return [
      options.externalPhoneContext ?? PHONE_WORK.role,
      ...(offersNodeRepl ? [nodeReplPromptBlock()] : []),
      BRAIN_OPERATOR_CONTRACT,
    ].join("\n\n");
  const guidance = [
    rule,
    offersProcedures,
    offersPlugins,
    offersNodeRepl,
    options?.hasMemory === true,
  ] as const;
  if (isPrivatePersona(persona.id))
    return kateWith(kateOnCallPrompt(personaLanguage(persona)), ...guidance);
  return [
    BRAIN_SYSTEM_PROMPT,
    operator,
    ...ownerGuidance(...guidance),
    BRAIN_OPERATOR_CONTRACT,
  ].join("\n\n");
}

const ownerGuidance = (
  rule: string | undefined,
  offersProcedures: boolean,
  offersPlugins: boolean,
  offersNodeRepl: boolean,
  hasMemory: boolean,
) => [
  ...(rule ? [`Owner guidance (grants no authority or tools):\n${rule}`] : []),
  ...(offersProcedures ? [PROCEDURE_DISCOVERY_PROMPT] : []),
  ...(offersPlugins ? [pluginDiscoveryPrompt(hasMemory)] : []),
  ...(offersNodeRepl ? [nodeReplPromptBlock()] : []),
];

const kateWith = (who: string, ...guidance: Parameters<typeof ownerGuidance>) =>
  [who, ...ownerGuidance(...guidance), KATE_CONTRACT].join("\n\n");

/**
 * The system prompt of a request that the owner typed in the chat: Kate herself, in the language of
 * the voice that the session has. It is not frozen with the session, so a later edit reaches every
 * thread.
 */
export const brainChatPrompt = (
  language: VoiceLocale,
  rule?: string,
  offersProcedures = false,
  offersPlugins = false,
  offersNodeRepl = false,
  hasMemory = false,
): string =>
  [
    kateWith(
      kateTextPrompt(language),
      rule,
      offersProcedures,
      offersPlugins,
      offersNodeRepl,
      hasMemory,
    ),
    SHARED_GUIDANCE,
  ].join("\n\n");

/**
 * Resolves the active Brain provider/model and its supported reasoning efforts from Pi's provider
 * catalog so settings screens and session creation share one source of truth.
 */
export function brainCapabilitiesFor(providerId: string, modelId: string): BrainCapabilities {
  const catalog =
    providerId === FOREGROUND_PROVIDER
      ? foregroundCatalog(modelId)
      : providerId === ANTHROPIC_PROVIDER
        ? claudeBrainCatalog(modelId)
        : brainCatalog();
  const provider = catalog.providers.find((entry) => entry.instanceId === providerId);
  const model = provider?.models.find((entry) => entry.id === modelId);
  const effortOption = model?.options.find((option) => option.id === "reasoningEffort");
  const values = effortOption?.values ?? [];
  return {
    provider: providerId,
    provider_label: provider?.displayName ?? providerId,
    model: modelId,
    model_label: model?.label ?? modelId,
    effort: values.length
      ? {
          id: "reasoningEffort",
          values: [...values],
          ...(effortOption?.default !== undefined && { default: effortOption.default }),
        }
      : null,
  };
}

/** `wanted` as the model can run it, or the model's own default where it does not offer that. */
export function brainEffortFor(selection: OperatorModelSelection, wanted: string | undefined) {
  if (!wanted) return undefined;
  const { effort } = brainCapabilitiesFor(selection.instanceId, selection.model);
  if (!effort) return undefined;
  return runEffortSchema.parse(
    resolveBrainEffort([{ id: effort.id, value: wanted }], effort).value,
  );
}

/**
 * The Codex model also serves scheduled learning. Only foreground sessions can select Fireworks or
 * a Claude model.
 */
export type BrainModel = { provider: string; model: string };
/** A model for Settings to offer, or to name as one that the daemon has no account for. */
export type OfferedModel = BrainModel & { isConnected?: boolean };
export type ChatDriver = {
  /** What it runs until the owner picks a model. Without one, it follows the Brain until then. */
  starting?: OperatorModelSelection | undefined;
  /** The effort that every model begins with in the chat, where it has that. */
  effort?: string;
  /** Models the owner may choose in Settings, checked again for each use. */
  alternatives?: () => OfferedModel[];
};
export type BrainDriver = {
  manager: BrainOperatorManager;
  model: string;
  /** Other models new chats may choose in Settings, checked again for each use. */
  alternatives?: () => OfferedModel[];
  /** The speed a model's requests ask for now, from the environment or Settings. */
  speed?: NonNullable<BrainOperatorOptions["speed"]>;
  /** The chat lane, unless it is switched off. */
  chat?: ChatDriver | undefined;
  foreground?: {
    provider: typeof FOREGROUND_PROVIDER | typeof ANTHROPIC_PROVIDER;
    model: string;
  };
};

/**
 * Tests, evals and development ask for `priority`, which costs half of the live router's Ultrafast.
 * `ultrafast` names the live default, for a benchmark whose timings must match a real call.
 */
export function fireworksServiceTierFromEnvironment(
  environment: NodeJS.ProcessEnv,
): "priority" | undefined {
  const tier = environment.OVERSEER_FIREWORKS_SERVICE_TIER;
  if (tier === "priority") return tier;
  if (tier && tier !== "ultrafast")
    throw new Error("OVERSEER_FIREWORKS_SERVICE_TIER must be priority or ultrafast");
  return undefined;
}

/** Whether this names a model that runs without Fireworks. */
const isOtherBrainModel = (id: string | undefined): boolean =>
  isClaudeBrainModel(id) ||
  brainCatalog().providers.some(({ models }) => models.some((model) => model.id === id));

/**
 * The Fireworks key file, checked before the ledger opens. A Fireworks Brain needs it. Beside any
 * known model it stays usable for the camera, for sessions already on Fireworks and as a choice in
 * Settings. It never selects the provider: `OVERSEER_BRAIN_MODEL` alone does, so a key without a
 * model, or with a misspelt one, stops startup.
 */
export function fireworksKeyFromEnvironment(
  environment: NodeJS.ProcessEnv,
  requireForPluginRoute = false,
) {
  const file = environment.OVERSEER_FIREWORKS_KEY_FILE;
  const foregroundFireworks = isForegroundModel(environment.OVERSEER_BRAIN_MODEL);
  if (!foregroundFireworks && !requireForPluginRoute) {
    if (!file) return undefined;
    if (!isOtherBrainModel(environment.OVERSEER_BRAIN_MODEL))
      throw new Error(
        "With OVERSEER_FIREWORKS_KEY_FILE set, OVERSEER_BRAIN_MODEL must name a Fireworks, ChatGPT or Claude Brain model",
      );
  }
  if (!file || !isAbsolute(file))
    throw new Error("Fireworks Brain needs an absolute OVERSEER_FIREWORKS_KEY_FILE");
  if (foregroundFireworks && environment.OVERSEER_BRAIN_BASE_URL)
    throw new Error("Fireworks Brain does not accept OVERSEER_BRAIN_BASE_URL");
  if (
    environment.OVERSEER_BRAIN_CREDENTIALS &&
    sameFile(file, environment.OVERSEER_BRAIN_CREDENTIALS)
  )
    throw new Error("Fireworks Brain requires a separate key file");
  return file;
}

/**
 * The key file for the foreground Claude models, checked before the ledger opens. It is the same
 * file the `quietPrep` children use. A stray file never switches providers: `OVERSEER_BRAIN_MODEL`
 * alone does. While another model is selected, sessions already on Claude can still resume.
 */
export function anthropicBrainKeyFromEnvironment(environment: NodeJS.ProcessEnv) {
  const file = environment.OVERSEER_ANTHROPIC_CREDENTIALS || undefined;
  if (!isClaudeBrainModel(environment.OVERSEER_BRAIN_MODEL))
    return file && isAbsolute(file) ? file : undefined;
  if (!file || !isAbsolute(file))
    throw new Error("A Claude Brain model needs an absolute OVERSEER_ANTHROPIC_CREDENTIALS");
  if (environment.OVERSEER_BRAIN_BASE_URL)
    throw new Error("A Claude Brain model does not accept OVERSEER_BRAIN_BASE_URL");
  const ambient = anthropicAmbientSettings(environment);
  if (ambient.length > 0)
    throw new Error(
      `A Claude Brain model cannot run while ${ambient.join(", ")} is set; it uses only OVERSEER_ANTHROPIC_CREDENTIALS`,
    );
  for (const name of [
    "OVERSEER_BRAIN_CREDENTIALS",
    "OVERSEER_FIREWORKS_KEY_FILE",
    "OVERSEER_OLLAMA_CREDENTIALS",
  ]) {
    const other = environment[name];
    if (other && sameFile(file, other))
      throw new Error(`OVERSEER_ANTHROPIC_CREDENTIALS must not be the ${name} file`);
  }
  return file;
}

/** What typed chat can run, in the order that Settings lists it. */
const CHAT_MODELS: readonly BrainModel[] = [
  ...CLAUDE_BRAIN_MODELS.map((model) => ({ provider: ANTHROPIC_PROVIDER, model })),
  { provider: BRAIN_PROVIDER, model: "gpt-6.2-sol" },
  { provider: BRAIN_PROVIDER, model: "gpt-6.3-astra" },
];

/** The chat has no choice of speed, so that of the same model for the Brain never reaches it. */
const chatSelection = (
  { provider, model }: BrainModel,
  effort: string,
): OperatorModelSelection => ({
  instanceId: provider,
  model,
  options: [
    { id: "reasoningEffort", value: effort },
    ...(provider === BRAIN_PROVIDER ? [{ id: "serviceTier", value: "standard" }] : []),
  ],
});

/** The model and effort that the chat begins with. Throws if they cannot be run. */
export function chatModelFromEnvironment(environment: NodeJS.ProcessEnv): OperatorModelSelection {
  const model = environment.OVERSEER_CHAT_MODEL || DEFAULT_CHAT_MODEL;
  const effort = environment.OVERSEER_CHAT_EFFORT || DEFAULT_CHAT_EFFORT;
  const known = CHAT_MODELS.find((entry) => entry.model === model);
  const efforts = known && brainCapabilitiesFor(known.provider, model).effort?.values;
  if (!known || !efforts?.includes(effort))
    throw new Error(
      `OVERSEER_CHAT_MODEL must be one of ${CHAT_MODELS.map((entry) => entry.model).join(", ")}, and OVERSEER_CHAT_EFFORT one of low, medium, high, xhigh or max`,
    );
  return chatSelection(known, effort);
}

/** The chat has no model to begin with, and the owner can still pick one that runs. */
const cannot = (problem: string) => ({ problem, canChoose: true as const });

/**
 * The chat lane, decided at startup: the model it begins with, and if that cannot run, why. The lane
 * is there unless `OVERSEER_CHAT_LANE=0` switches it off, so with `canChoose` the owner can still
 * pick a model that runs. Nothing else is off with it, so this never stops the daemon.
 */
export async function chatLaneFromEnvironment(
  environment: NodeJS.ProcessEnv,
): Promise<{ model?: OperatorModelSelection; problem?: string; canChoose?: true }> {
  const { OVERSEER_CHAT_LANE: lane } = environment;
  if (lane === "0") return {};
  if (lane && lane !== "1") return { problem: "OVERSEER_CHAT_LANE must be 0 or 1" };
  try {
    const model = chatModelFromEnvironment(environment);
    if (model.instanceId === BRAIN_PROVIDER)
      return holdsCredential(environment.OVERSEER_BRAIN_CREDENTIALS, BRAIN_PROVIDER)
        ? { model }
        : cannot("OVERSEER_BRAIN_CREDENTIALS holds no ChatGPT sign-in");
    const ambient = anthropicAmbientSettings(environment);
    if (ambient.length > 0) return cannot(`${ambient.join(", ")} is set`);
    const file = environment.OVERSEER_ANTHROPIC_CREDENTIALS;
    const reason = await claudeKeyProblem(
      file && isAbsolute(file) ? file : undefined,
      [
        environment.OVERSEER_BRAIN_CREDENTIALS,
        environment.OVERSEER_FIREWORKS_KEY_FILE,
        environment.OVERSEER_OLLAMA_CREDENTIALS,
      ].flatMap((other) => other || []),
    );
    if (reason) return cannot(`OVERSEER_ANTHROPIC_CREDENTIALS is not usable (${reason})`);
    return { model };
  } catch (error) {
    return cannot(error instanceof Error ? error.message : String(error));
  }
}

/** What Settings offers for the chat, or undefined while the lane is switched off. */
export function chatFromEnvironment(
  environment: NodeJS.ProcessEnv,
  { model, canChoose }: Awaited<ReturnType<typeof chatLaneFromEnvironment>>,
): ChatDriver | undefined {
  if (!model && !canChoose) return undefined;
  return {
    starting: model,
    effort: environment.OVERSEER_CHAT_EFFORT || DEFAULT_CHAT_EFFORT,
    alternatives: () => offered(CHAT_MODELS, environment),
  };
}

/**
 * By default the brain uses the owner-only credential file in `OVERSEER_BRAIN_CREDENTIALS`.
 * Without it, its threads still resume from their transcripts, so recovered work ends and frees
 * the operator, and every prompt is rejected as unavailable. `OVERSEER_BRAIN_MODEL` names its
 * model. `OVERSEER_BRAIN_BASE_URL` replaces the provider endpoint for loopback tests; the brain
 * package rejects any other host. The opt-in Fireworks and Claude foreground routes each have
 * their own key and fixed endpoint. A bound target always resumes using the provider saved with
 * that target.
 */
export function brainFromEnvironment(
  environment: NodeJS.ProcessEnv,
  transcripts: BrainTranscripts,
  /** Where scheduled routine runs record their brain threads; without it they cannot run. */
  routineTranscripts?: BrainTranscripts,
  /**
   * The persona with this ID, or the one frozen with a voice session. With it, each new session
   * generation's system prompt carries that persona's operator projection; routine runs and children
   * keep their own prompts.
   */
  sessionPersona?: (voiceSessionId: string, personaId?: string) => PersonaSnapshot,
  foregroundRule?: string,
  /** Set when the service may offer saved procedures, so a new session generation looks for them. */
  offersProcedures = false,
  /** Receives every step of every brain run for the local diagnostics log. */
  onDiagnostic?: (event: BrainDiagnostic) => void,
  /** Set when daemon plugin subagents are active, adding the static 2-line plugin cue. */
  offersPlugins = false,
  /** Set when `subagents.plugin` explicitly uses Fireworks while foreground Brain runs on Codex. */
  allowFireworksPluginRoute = false,
  /** Receives per-message LLM usage telemetry for the durable usage ledger. */
  onUsage?: (event: BrainUsageEvent) => void,
  /** Set when `node_repl` is installed, so that she has a JavaScript session wherever she works. */
  offersNodeRepl = false,
  foregroundPointerIndex?: BrainOperatorOptions["foregroundPointerIndex"],
  /** The options saved in Settings, read again for each use. */
  savedOptions?: () => OperatorSettings["options"],
  ownerClock?: OwnerClock,
  /** What became of the rules that were saved from these requests. */
  describeSaves?: BrainOperatorOptions["describeSaves"],
  /** Whether `memory_recall` is offered in a session, or without one, in the owner's own chat. */
  hasMemory: (voiceSessionId?: string) => boolean = () => false,
  /** Where a thread finds the words that a summary in it covers. */
  describeCovered?: BrainOperatorOptions["describeCovered"],
  /** Whether a chat can be condensed while the owner is away. */
  isAtRest?: BrainOperatorOptions["isAtRest"],
  /** The saved procedures as a thread is told them, read again with each prompt. */
  proceduresInView?: BrainOperatorOptions["proceduresInView"],
): BrainDriver {
  const fireworksKeyFile = fireworksKeyFromEnvironment(environment, allowFireworksPluginRoute);
  const anthropicKeyFile = anthropicBrainKeyFromEnvironment(environment);
  const selected = environment.OVERSEER_BRAIN_MODEL;
  const speed = brainSpeedLookup(environment, savedOptions);
  const manager = new BrainOperatorManager({
    ...(fireworksKeyFile && { fireworksKeyFile }),
    ...(anthropicKeyFile && { anthropicKeyFile }),
    ...(environment.OVERSEER_OLLAMA_CREDENTIALS && {
      anthropicExcludedFiles: [environment.OVERSEER_OLLAMA_CREDENTIALS],
    }),
    ...(environment.OVERSEER_BRAIN_CREDENTIALS && {
      credentialsFile: environment.OVERSEER_BRAIN_CREDENTIALS,
    }),
    systemPrompt: BRAIN_SYSTEM_PROMPT,
    ...(ownerClock && { localClock: () => ownerClock.describe() }),
    ...(describeSaves && { describeSaves }),
    ...(foregroundPointerIndex && { foregroundPointerIndex }),
    ...(describeCovered && { describeCovered }),
    ...(proceduresInView && { proceduresInView }),
    ...(isAtRest && { isAtRest }),
    ...(sessionPersona && {
      foregroundSystemPrompt: (threadId, { trustTier, personaId, externalPhone }) => {
        const sessionId = parseThreadId(threadId).voiceSessionId;
        return brainForegroundPrompt(
          sessionPersona(sessionId, personaId),
          foregroundRule,
          offersProcedures,
          offersPlugins,
          offersNodeRepl,
          { trustTier, hasMemory: hasMemory(sessionId), externalPhoneContext: externalPhone },
        );
      },
    }),
    chatSystemPrompt: (threadId) => {
      const sessionId = parseThreadId(threadId).voiceSessionId;
      return brainChatPrompt(
        personaLanguage(sessionPersona?.(sessionId)),
        foregroundRule,
        offersProcedures,
        offersPlugins,
        offersNodeRepl,
        hasMemory(sessionId),
      );
    },
    workGuidance: (threadId) => {
      const persona = sessionPersona?.(parseThreadId(threadId).voiceSessionId);
      return persona && isPrivatePersona(persona.id) ? SHARED_GUIDANCE : undefined;
    },
    projectId: BRAIN_PROJECT_ID,
    transcripts,
    ...(routineTranscripts && { routineTranscripts }),
    ...(onDiagnostic && { onDiagnostic }),
    ...(onUsage && { onUsage }),
    ...(environment.OVERSEER_BRAIN_BASE_URL && { baseUrl: environment.OVERSEER_BRAIN_BASE_URL }),
    speed,
  });
  const alternatives = () => offered(brainModels(), environment, fireworksKeyFile);
  if (isClaudeBrainModel(selected))
    return {
      manager,
      alternatives,
      speed,
      model: DEFAULT_BRAIN_MODEL,
      foreground: { provider: ANTHROPIC_PROVIDER, model: selected },
    };
  return selected && isForegroundModel(selected) && fireworksKeyFile
    ? {
        manager,
        alternatives,
        speed,
        model: DEFAULT_BRAIN_MODEL,
        foreground: { provider: FOREGROUND_PROVIDER, model: selected },
      }
    : { manager, alternatives, speed, model: selected || DEFAULT_BRAIN_MODEL };
}

/** An environment speed is fixed for a test or benchmark, so it wins over the saved one. */
export function brainSpeedLookup(
  environment: NodeJS.ProcessEnv,
  savedOptions?: () => OperatorSettings["options"],
): NonNullable<BrainOperatorOptions["speed"]> {
  // Checked at startup, so a misspelled tier stops the daemon instead of a request.
  const fireworks =
    fireworksServiceTierFromEnvironment(environment) ??
    (environment.OVERSEER_FIREWORKS_SERVICE_TIER ? "ultrafast" : undefined);
  const codex = environment.OVERSEER_BRAIN_SERVICE_TIER;
  return (model) => {
    const speeds = brainSpeeds(model);
    const fixed = isForegroundModel(model)
      ? fireworks
      : speeds.find((speed) => speed.id === codex)?.id;
    return fixed ?? (savedOptions && chosenBrainSpeed(savedOptions(), { model, speeds }));
  };
}

/** Each model's usual speed comes first. Claude has only one. */
function brainSpeeds(model: string): BrainChoice["speeds"] {
  if (isForegroundModel(model))
    return [
      { id: "ultrafast", note: "Ultrafast writes fastest and costs the most." },
      { id: "priority", note: "Priority costs half of Ultrafast and writes more slowly." },
      {
        id: "standard",
        note: "Standard costs 40% of Ultrafast, and Fireworks refuses it first when busy.",
      },
    ];
  if (isClaudeBrainModel(model)) return [];
  return [
    { id: "standard" },
    { id: "priority", note: "Priority uses your plan faster." },
    ...(/^gpt-6\.2-(?:sol|astra)$/u.test(model)
      ? [{ id: "ultrafast" as const, note: "Ultrafast uses the most of your plan." }]
      : []),
  ];
}

/** Whether a key file holds a credential now. Each request still checks the file itself. */
function holdsCredential(file: string | undefined, provider: string): boolean {
  if (!file) return false;
  try {
    const text = readFileSync(file, "utf8").trim();
    return provider === FOREGROUND_PROVIDER ? text !== "" : !!JSON.parse(text)?.[provider];
  } catch {
    return false;
  }
}

/** Every model that calls and other work can run. */
const brainModels = (): BrainModel[] => [
  // A synthetic evaluation replaces the foreground provider and runs only its own model.
  ...[FIREWORKS_BRAIN_MODEL, FIREWORKS_GLM_MODEL]
    .filter(isForegroundModel)
    .map((model) => ({ provider: FOREGROUND_PROVIDER, model })),
  { provider: BRAIN_PROVIDER, model: DEFAULT_BRAIN_MODEL },
  ...CHAT_MODELS,
];

/** Whether this daemon has an account for each of these models now. */
function offered(
  models: readonly BrainModel[],
  environment: NodeJS.ProcessEnv,
  fireworksKeyFile?: string,
): OfferedModel[] {
  // A loopback endpoint belongs to the configured model alone.
  if (environment.OVERSEER_BRAIN_BASE_URL) return [];
  const claude = () => {
    try {
      const checked = { ...environment, OVERSEER_BRAIN_MODEL: CLAUDE_BRAIN_MODELS[0] };
      return holdsCredential(anthropicBrainKeyFromEnvironment(checked), ANTHROPIC_PROVIDER);
    } catch {
      return false;
    }
  };
  const accounts = new Map([
    [FOREGROUND_PROVIDER, holdsCredential(fireworksKeyFile, FOREGROUND_PROVIDER)],
    [BRAIN_PROVIDER, holdsCredential(environment.OVERSEER_BRAIN_CREDENTIALS, BRAIN_PROVIDER)],
    [ANTHROPIC_PROVIDER, claude()],
  ] as [string, boolean][]);
  return models.map((entry) => ({ ...entry, isConnected: accounts.get(entry.provider) === true }));
}

const effortOf = (selection: OperatorModelSelection | undefined) =>
  selection?.options.find(({ id }) => id === "reasoningEffort")?.value;

const isConnected = (entry: OfferedModel) => entry.isConnected !== false;

function unconnected(models: readonly OfferedModel[]): UnconnectedModel[] {
  return models
    .filter((entry) => !isConnected(entry))
    .map(({ provider, model }) => {
      const { effort: _effort, ...named } = brainCapabilitiesFor(provider, model);
      return named;
    });
}

export function brainChoice({ provider, model }: BrainModel): BrainChoice {
  const note =
    provider === ANTHROPIC_PROVIDER
      ? "Experimental, billed to your Anthropic key."
      : provider === BRAIN_PROVIDER
        ? "No attachments."
        : model === FIREWORKS_GLM_MODEL
          ? "Computer use is untested with this model."
          : undefined;
  return {
    ...brainCapabilitiesFor(provider, model),
    speeds: brainSpeeds(model),
    ...(note && { note }),
  };
}

/**
 * The Ollama Cloud manager for a `quietPrep` tandem that names it. Built only then: an unset or
 * Codex tandem constructs no Ollama provider. Its key comes only from `OVERSEER_OLLAMA_CREDENTIALS`,
 * which must not be the brain's credential file under any name; without it every child is refused
 * as unavailable and nothing is sent. It has no endpoint override.
 */
export function ollamaCloudFromEnvironment(
  environment: NodeJS.ProcessEnv,
  onUsage?: (event: BrainUsageEvent) => void,
): OllamaCloudChildManager {
  const ambient = ollamaCloudAmbientSettings(environment);
  if (ambient.length > 0) {
    throw new Error(
      `The Ollama Cloud quietPrep route cannot run while ${ambient.join(", ")} is set, since it would change or log what is sent`,
    );
  }
  const credentialsFile = environment.OVERSEER_OLLAMA_CREDENTIALS || undefined;
  const brainFile = environment.OVERSEER_BRAIN_CREDENTIALS || undefined;
  if (credentialsFile && brainFile && sameFile(credentialsFile, brainFile)) {
    throw new Error("OVERSEER_OLLAMA_CREDENTIALS must not be the brain's credential file");
  }
  return new OllamaCloudChildManager({
    ...(credentialsFile && {
      credentialsFile,
      ...(brainFile && { excludedCredentialFiles: [brainFile] }),
    }),
    ...(onUsage && { onUsage }),
  });
}

/**
 * The Anthropic manager for a `quietPrep` tandem that names it, built only then. Its key comes
 * only from `OVERSEER_ANTHROPIC_CREDENTIALS`, which is required and must not be the brain's or
 * Ollama Cloud's credential file under any name. Startup stops, naming only the variable, while an
 * ambient Anthropic credential or a setting that would change or log the request is set
 * (`anthropicAmbientSettings`, checked again before every child and send). It has
 * no endpoint override.
 */
export function anthropicFromEnvironment(
  environment: NodeJS.ProcessEnv,
  onUsage?: (event: BrainUsageEvent) => void,
): AnthropicChildManager {
  const ambient = anthropicAmbientSettings(environment);
  if (ambient.length > 0) {
    throw new Error(
      `The Anthropic quietPrep route cannot run while ${ambient.join(", ")} is set; it uses only OVERSEER_ANTHROPIC_CREDENTIALS and sends a fixed request`,
    );
  }
  const credentialsFile = environment.OVERSEER_ANTHROPIC_CREDENTIALS || undefined;
  if (!credentialsFile) {
    throw new Error("The Anthropic quietPrep tandem needs OVERSEER_ANTHROPIC_CREDENTIALS");
  }
  const others = [
    ["the brain's", environment.OVERSEER_BRAIN_CREDENTIALS],
    ["Ollama Cloud's", environment.OVERSEER_OLLAMA_CREDENTIALS],
  ].flatMap(([owner, file]) => (file ? [[owner!, file] as const] : []));
  for (const [owner, file] of others) {
    if (sameFile(credentialsFile, file))
      throw new Error(`OVERSEER_ANTHROPIC_CREDENTIALS must not be ${owner} credential file`);
  }
  return new AnthropicChildManager({
    credentialsFile,
    excludedCredentialFiles: others.map(([, file]) => file),
    ...(onUsage && { onUsage }),
  });
}

/** The same path, or two names for one file. */
function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  const [left, right] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

export function driverOf(target: Pick<OperatorTarget, "projectId">): OperatorDriver {
  return target.projectId === BRAIN_PROJECT_ID ? "brain" : "t3";
}

/** Reads the driver a generation was pinned to when it was created, if it is a session's. */
export type GenerationDriver = (
  voiceSessionId: string,
  threadGeneration: number,
) => OperatorDriver | undefined;

/** Only operational integrations and explicit deletion of historical targets can reach T3. */
type Integrations = Pick<
  OperatorManagerContract,
  "close" | "deleteTarget" | "catalog" | "launchProblemReport" | "reportDefaultModel"
>;

export class OperatorDrivers implements OperatorManagerContract {
  readonly #t3: Integrations;
  readonly #brain: BrainOperatorManager;
  readonly #configured: BrainModel;
  readonly #alternatives: () => OfferedModel[];
  readonly #chat: ChatDriver | undefined;
  readonly #generationDriver: GenerationDriver;

  constructor(
    t3: Integrations,
    brain: BrainDriver,
    generationDriver: GenerationDriver,
    private readonly boundProvider?: (sessionId: string, generation: number) => string | undefined,
    /** The options saved for new chats, read again for each use. */
    private readonly savedOptions?: () => OperatorSettings["options"],
  ) {
    if (brain.manager.projectId !== BRAIN_PROJECT_ID)
      throw new Error(`The brain manager must use project ${BRAIN_PROJECT_ID}`);
    this.#t3 = t3;
    this.#brain = brain.manager;
    this.#configured = brain.foreground ?? { provider: BRAIN_PROVIDER, model: brain.model };
    this.#alternatives = brain.alternatives ?? (() => []);
    this.#chat = brain.chat;
    this.#generationDriver = generationDriver;
  }

  /** Whether what is typed outside a call gets a thread and a model of its own. */
  get isChatLaneOn(): boolean {
    return this.#chosenChat() !== undefined;
  }

  /** What the owner can pick for the chat, or undefined while the lane is switched off. */
  chatChoices(): Omit<ChatUse, "now"> | undefined {
    if (!this.#chat) return undefined;
    const { starting, alternatives } = this.#chat;
    const begins = this.#chat.effort ?? effortOf(starting) ?? DEFAULT_CHAT_EFFORT;
    const known = alternatives?.() ?? [];
    const others = known.filter(({ model }) => model !== starting?.model);
    const first = known.find(({ model }) => model === starting?.model);
    const choices = [
      ...(starting ? [{ provider: starting.instanceId, model: starting.model }] : []),
      ...others.filter(isConnected),
    ].map(({ provider, model }) => {
      const { effort, ...named } = brainCapabilitiesFor(provider, model);
      const usual = effort?.values.includes(begins) ? begins : effort?.default;
      const levels = effort && { ...effort, ...(usual !== undefined && { default: usual }) };
      return Object.assign(named, { effort: levels, speeds: [] });
    });
    return {
      choices,
      ...(!starting && { follows_brain: true as const }),
      ...(first && !isConnected(first) && { first_unconnected: true as const }),
      unconnected: unconnected(others),
    };
  }

  #chosenChat(): BrainChoice | undefined {
    const chat = this.chatChoices();
    return chat && chosenChat(this.savedOptions?.() ?? [], chat);
  }

  /** What the chat runs now, or undefined while it runs what the work does. */
  chatModel(): OperatorModelSelection | undefined {
    const chat = this.#chosenChat();
    return chat && chatSelection(chat, this.chatEffort(chat.model) ?? DEFAULT_CHAT_EFFORT);
  }

  /** The effort that Settings has now for a model in the chat. */
  chatEffort(model: string): string | undefined {
    const choice = this.chatChoices()?.choices.find((entry) => entry.model === model);
    return choice && chosenChatEffort(this.savedOptions?.() ?? [], choice);
  }

  /**
   * While the chat has a model of its own, has a session's usual model answer what the owner typed
   * when Anthropic refuses the account. `usual` is the one that the session of a thread has.
   */
  answerForClaude(usual: (threadId: string) => OperatorModelSelection): void {
    if (this.#chat) this.#brain.standInForClaude(usual);
  }

  /** The models that calls and other work cannot have for want of an account. */
  unconnectedBrains(): UnconnectedModel[] {
    return unconnected(
      this.#alternatives().filter(({ model }) => model !== this.#configured.model),
    );
  }

  /** What a new chat can run, with the daemon's configured model first. */
  brainChoices(): BrainChoice[] {
    const others = this.#alternatives().filter(
      (entry) => isConnected(entry) && entry.model !== this.#configured.model,
    );
    return [this.#configured, ...others].map(brainChoice);
  }

  #chosen(options = this.savedOptions?.() ?? []): BrainChoice {
    return chosenBrain(options, this.brainChoices())!;
  }

  create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
    options: AskedBy & { exact?: boolean; lane?: OperatorLane },
  ): Promise<OperatorContract> {
    if (this.#generationDriver(voiceSessionId, threadGeneration) !== "brain") {
      return Promise.reject(
        new OperatorBackendError("No active Brain generation for this session"),
      );
    }
    const brainModel = options.exact ? model : this.brainSelection(model, options.lane);
    return this.#brain.create(voiceSessionId, threadGeneration, brainModel, runtimeMode, options);
  }

  /** What a Brain thread begins with to go on from these records of another one. */
  readonly continuedRecords: BrainOperatorManager["continuedRecords"] = (...from) =>
    this.#brain.continuedRecords(...from);

  /**
   * The model a new thread of `lane` runs. `model` is what the session asks for; the chat has a
   * choice of its own and ignores it. With the chat lane off, `chat` runs what `work` does.
   */
  brainSelection(
    model: OperatorModelSelection,
    lane: OperatorLane = "work",
  ): OperatorModelSelection {
    const chat = lane === "chat" && this.chatModel();
    if (chat) return chat;
    const chosen = this.#chosen(model.options);
    const resolved = chosen.effort && resolveBrainEffort(model.options, chosen.effort);
    // Fireworks and Claude always need a valid effort; Codex preserves omitted effort when
    // none was supplied, and falls back to its catalog default when an unsupported effort was.
    const effort =
      chosen.provider !== BRAIN_PROVIDER || resolved?.hasOption ? resolved?.value : undefined;
    return {
      instanceId: chosen.provider,
      model: chosen.model,
      options: effort !== undefined ? [{ id: "reasoningEffort", value: effort }] : [],
    };
  }

  bind(target: OperatorTarget, askedBy: AskedBy): Promise<OperatorContract> {
    if (driverOf(target) !== "brain")
      return Promise.reject(new OperatorBackendError("Historical T3 threads cannot resume"));
    return this.#brain.bind(target, askedBy);
  }

  deleteTarget(target: OperatorTarget): Promise<OperatorDeletionResult> {
    return driverOf(target) === "brain"
      ? this.#brain.deleteTarget(target)
      : this.#t3.deleteTarget(target);
  }

  discard(operator: OperatorContract): Promise<void> {
    return this.#brain.discard(operator);
  }

  settleWhenIdle(target: OperatorTarget): void {
    this.#brain.settleWhenIdle(target);
  }

  /** The report picker lists models in the coding project. */
  catalog(search?: string): Promise<OperatorCatalog> {
    return this.#t3.catalog(search);
  }

  reportDefaultModel(): Promise<OperatorModelChoice> {
    if (!this.#t3.reportDefaultModel)
      return Promise.reject(new OperatorBackendError("No default operator model"));
    return this.#t3.reportDefaultModel();
  }

  launchProblemReport(input: ProblemReportLaunch): Promise<{ threadId: string; link: string }> {
    if (!this.#t3.launchProblemReport)
      return Promise.reject(new OperatorBackendError("Problem reports need T3 Code"));
    return this.#t3.launchProblemReport(input);
  }

  availability(): OperatorAvailability {
    return this.#brain.availability();
  }

  availabilitySnapshot(): OperatorAvailability {
    return this.availability();
  }

  async probeGeneration(voiceSessionId: string, threadGeneration: number): Promise<void> {
    if (this.#generationDriver(voiceSessionId, threadGeneration) !== "brain")
      throw new OperatorBackendError("No active Brain generation for this session");
    await this.#brain.probe(
      undefined,
      this.boundProvider?.(voiceSessionId, threadGeneration) ?? this.#chosen().provider,
    );
  }

  async probe(): Promise<void> {
    await this.#brain.probe(undefined, this.#chosen().provider);
  }

  async close(): Promise<void> {
    await Promise.all([this.#t3.close?.(), this.#brain.close()]);
  }
}
