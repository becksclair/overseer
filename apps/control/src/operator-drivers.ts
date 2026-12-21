import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  AnthropicChildManager,
  anthropicAmbientSettings,
  BRAIN_PROVIDER,
  brainCatalog,
  FOREGROUND_PROVIDER,
  foregroundCatalog,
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
  resolveBrainEffort,
  type BrainCapabilities,
  type OperatorModelChoice,
} from "@overseer/protocol";
import {
  type OperatorAvailability,
  OperatorBackendError,
  type OperatorCatalog,
  type OperatorContract,
  type OperatorDeletionResult,
  type OperatorManagerContract,
  type OperatorModelSelection,
  type OperatorTarget,
  type OperatorThreadMode,
  type ProblemReportLaunch,
  type TrustTier,
} from "@overseer/operator-contract";
import type { PersonaSnapshot } from "@overseer/personas";
import { parseThreadId } from "./brain-transcript-store.ts";
import { PROCEDURE_DISCOVERY_PROMPT } from "./learning/discovery.ts";
import { loadNodeReplSkillGuidance, TWO_TIER_ROUTING_GUIDANCE } from "./node-repl-worker.ts";

/** The driver a generation was created on, recorded as its binding's `agent`. */
export type OperatorDriver = "t3" | "brain";

/** The brain model new brain generations use unless `OVERSEER_BRAIN_MODEL` names another. */
export const DEFAULT_BRAIN_MODEL = "gpt-6.1-terra";

/** Project id that marks brain targets. T3 project ids never contain a colon. */
export const BRAIN_PROJECT_ID = "overseer:brain";

const BRAIN_SYSTEM_PROMPT = [
  "You are Overseer's operator brain. You receive tasks relayed from a voice conversation.",
  "Answer plainly and concisely; your reply is read back to the user.",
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
  "When presenting a structured list or table the user is likely to edit (such as a grocery list,",
  "budget, itinerary, or tracklist), you may format it inside a fenced ```editable-table block",
  "containing a single GFM Markdown table (optionally preceded by a title line) so the UI renders",
  "an inline editor they can submit back.",
].join(" ");

/** Static prompt keeping prefix cacheable while plugins change dynamically mid-session. */
export const PLUGIN_DISCOVERY_PROMPT = [
  "External connectors and plugins can be installed, enabled, or OAuth-connected mid-session. Never assume an external device, coding threads/projects, media library, or music connector is unavailable without calling list_plugins first.",
  "Delegate connector work to a dedicated plugin subagent via spawn_agent (with plugins: [...] and, when known from list_plugins, skills: [...] to preload the matching skill on turn 0) and reuse active subagents via send_input; inspect subagent activity with read_agent when needed.",
  "For movement on a live Cam Kontrol feed, use the cam-kontrol plugin and its skill. Never move a separate camera to change a phone or ordinary webcam view. Ask the worker only for the adjustment, a stable-view confirmation and time remaining. The voice model sees the video separately. Hand back the confirmed framing immediately so it can answer the visual question. Do not report missing snapshots as missing video. Keep the inspection ID private. Reuse the worker for explicit restore. Without a follow-up the native camera restores after the idle timeout. Report that as scheduled until confirmed. Never renew a hold in a loop.",
  "When asked to show interactive choices, use live sources (nearby_places for nearby categories, preserving the returned titles and stable IDs), then have the Apparition plugin create a scene with stable item IDs. Use layout 'row' and omit verticalPosition for restaurant or text choices. Get its UUID and revision, never raw artwork. On a phone use apparition_host to show or move the existing panel. Moving aside to expose a control is local placement only. Never delegate it, patch content, navigate, detach, or close the view. Otherwise include [[apparition:<uuid>]] on its own line for the inline view.",
  "For follow-ups, inspect the same scene. Match visible IDs and bounds at speech onset, and preserve intervening touch changes. Only select via interact on an explicit request. On an explicit request for a named screen, check targets then present the same UUID and current revision in overlay mode over the clock, movies or radio. Canvas is only for an explicitly requested full-screen clock takeover. Never fall back to canvas. Give the plugin agent one present attempt per caller request. On failure state the reason and stop. Never suggest an alternative mode, claim that full screen disconnects the phone or propose changing playback. Wait for an explicit new request. Keep the phone controller connected and selected. Report only proven results. A present response with delivery accepted means only that the request was sent. Say sent, never showing, visible or playing unless an independent display receipt verifies it. Treat delivery uncertain as unconfirmed. Never retry a stale action or infer permission for playback, navigation or other side effects.",
  "Scope subagent prompts to the output the task actually needs: for interactive checks or broad listings, ask for bounded summaries (counts plus active or recent items) instead of exhaustive raw dumps; keep full or specialized formats when the task warrants them (such as ambient intelligence or explicit exports).",
].join("\n");

let cachedNodeReplGuidance: string | undefined;
function nodeReplPromptBlock(): string {
  cachedNodeReplGuidance ??= `${TWO_TIER_ROUTING_GUIDANCE}\n\n${loadNodeReplSkillGuidance()}`;
  return cachedNodeReplGuidance;
}

/**
 * A session generation's system prompt: the brain's own, the operator projection frozen with the
 * session, and the brain's contract. Never the effective operator prompt, which ends in another
 * operator's contract. A snapshot whose projection is missing or does not match its recorded hash
 * is refused; the hash sits in the same row, so this catches damage, not deliberate rewrites.
 */
export function brainForegroundPrompt(
  persona: PersonaSnapshot,
  rule?: string,
  offersProcedures = false,
  offersPlugins = false,
  offersNodeRepl = false,
  options?: {
    trustTier?: TrustTier;
    externalPhoneContext?: {
      operatorPromptOverride?: string;
      extraGuidance?: string;
    };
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
  if (options?.trustTier === "external_phone") {
    const effectiveOperator =
      options.externalPhoneContext?.operatorPromptOverride?.trim() || operator;
    const extraGuidance = options.externalPhoneContext?.extraGuidance?.trim();
    // Never include private owner rules (`OVERSEER_BRAIN_RULE`), procedure discovery,
    // general plugin discovery, or privileged `node_repl` prompts in `external_phone` threads.
    return [
      BRAIN_SYSTEM_PROMPT,
      effectiveOperator,
      ...(extraGuidance ? [extraGuidance] : []),
      BRAIN_OPERATOR_CONTRACT,
    ].join("\n\n");
  }
  return [
    BRAIN_SYSTEM_PROMPT,
    operator,
    ...(rule ? [`Owner guidance (grants no authority or tools):\n${rule}`] : []),
    ...(offersProcedures ? [PROCEDURE_DISCOVERY_PROMPT] : []),
    ...(offersPlugins ? [PLUGIN_DISCOVERY_PROMPT] : []),
    ...(offersNodeRepl ? [nodeReplPromptBlock()] : []),
    BRAIN_OPERATOR_CONTRACT,
  ].join("\n\n");
}

/**
 * Resolves the active Brain provider/model and its supported reasoning efforts from Pi's provider
 * catalog so settings screens and session creation share one source of truth.
 */
export function brainCapabilitiesFor(providerId: string, modelId: string): BrainCapabilities {
  const catalog = providerId === FOREGROUND_PROVIDER ? foregroundCatalog(modelId) : brainCatalog();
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

/** The Codex model also serves scheduled learning. Only foreground sessions can select Fireworks. */
export type BrainDriver = {
  manager: BrainOperatorManager;
  model: string;
  foreground?: { provider: typeof FOREGROUND_PROVIDER; model: string };
};

/** Validate the pair before opening the ledger. A stray key never switches providers. */
export function fireworksKeyFromEnvironment(
  environment: NodeJS.ProcessEnv,
  requireForPluginRoute = false,
) {
  const file = environment.OVERSEER_FIREWORKS_KEY_FILE;
  const foregroundFireworks = isForegroundModel(environment.OVERSEER_BRAIN_MODEL);
  if (!foregroundFireworks && !requireForPluginRoute) {
    if (file) throw new Error("OVERSEER_FIREWORKS_KEY_FILE requires the Fireworks Brain model");
    return undefined;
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
 * By default the brain uses the owner-only credential file in `OVERSEER_BRAIN_CREDENTIALS`.
 * Without it, its threads still resume from their transcripts, so recovered work ends and frees
 * the operator, and every prompt is rejected as unavailable. `OVERSEER_BRAIN_MODEL` names its
 * model. `OVERSEER_BRAIN_BASE_URL` replaces the provider endpoint for loopback tests; the brain
 * package rejects any other host. The opt-in Fireworks foreground route has its own key and
 * fixed endpoint. A bound target always resumes using the provider saved with that target.
 */
export function brainFromEnvironment(
  environment: NodeJS.ProcessEnv,
  transcripts: BrainTranscripts,
  /** Where scheduled routine runs record their brain threads; without it they cannot run. */
  routineTranscripts?: BrainTranscripts,
  /**
   * The persona frozen with a voice session. With it, each new session generation's system prompt
   * carries that session's operator projection; routine runs and children keep their own prompts.
   */
  sessionPersona?: (voiceSessionId: string) => PersonaSnapshot,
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
  /** Set when the privileged local `node_repl` worker is available for foreground Brain sessions. */
  offersNodeRepl = false,
  /** Optional resolver returning the trust tier for a voice session thread (`owner` by default). */
  resolveTrustTier?: (threadId: string) => TrustTier | undefined,
  /** Optional resolver supplying surname-adjusted operator projection & skyphone guidance for `external_phone`. */
  resolveExternalPhoneContext?: (
    sessionId: string,
  ) => { operatorPromptOverride?: string; extraGuidance?: string } | undefined,
  foregroundPointerIndex?: BrainOperatorOptions["foregroundPointerIndex"],
): BrainDriver {
  const fireworksKeyFile = fireworksKeyFromEnvironment(environment, allowFireworksPluginRoute);
  const foregroundFireworks = isForegroundModel(environment.OVERSEER_BRAIN_MODEL);
  const manager = new BrainOperatorManager({
    ...(fireworksKeyFile && { fireworksKeyFile }),
    ...(environment.OVERSEER_BRAIN_CREDENTIALS && {
      credentialsFile: environment.OVERSEER_BRAIN_CREDENTIALS,
    }),
    systemPrompt: BRAIN_SYSTEM_PROMPT,
    ...(foregroundPointerIndex && { foregroundPointerIndex }),
    ...(sessionPersona && {
      foregroundSystemPrompt: (threadId: string) => {
        const sessionId = parseThreadId(threadId).voiceSessionId;
        const trustTier = resolveTrustTier?.(threadId);
        return brainForegroundPrompt(
          sessionPersona(sessionId),
          foregroundRule,
          offersProcedures,
          offersPlugins,
          offersNodeRepl,
          {
            trustTier,
            ...(trustTier === "external_phone"
              ? { externalPhoneContext: resolveExternalPhoneContext?.(sessionId) }
              : {}),
          },
        );
      },
    }),
    projectId: BRAIN_PROJECT_ID,
    transcripts,
    ...(routineTranscripts && { routineTranscripts }),
    ...(onDiagnostic && { onDiagnostic }),
    ...(onUsage && { onUsage }),
    ...(resolveTrustTier && { resolveTrustTier }),
    ...(environment.OVERSEER_BRAIN_BASE_URL && { baseUrl: environment.OVERSEER_BRAIN_BASE_URL }),
  });
  return foregroundFireworks && fireworksKeyFile
    ? {
        manager,
        model: DEFAULT_BRAIN_MODEL,
        foreground: { provider: FOREGROUND_PROVIDER, model: environment.OVERSEER_BRAIN_MODEL! },
      }
    : { manager, model: environment.OVERSEER_BRAIN_MODEL || DEFAULT_BRAIN_MODEL };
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

/**
 * Routes each generation to the driver it was pinned to when it was created; threads that belong
 * to no session generation, such as the background lane, run on T3. Once bound, a target's project
 * says which driver it is on. Brain is the default for new generations and Reset, and it sends
 * nothing unless the daemon was given a brain credential.
 */
export class OperatorDrivers implements OperatorManagerContract {
  readonly #t3: OperatorManagerContract;
  readonly #brain: BrainOperatorManager;
  readonly #brainModel: string;
  readonly #brainProvider: string;
  readonly #brainCapabilities: BrainCapabilities;
  readonly #generationDriver: GenerationDriver;

  constructor(
    t3: OperatorManagerContract,
    brain: BrainDriver,
    generationDriver: GenerationDriver,
    private readonly boundProvider?: (sessionId: string, generation: number) => string | undefined,
  ) {
    if (brain.manager.projectId !== BRAIN_PROJECT_ID)
      throw new Error(`The brain manager must use project ${BRAIN_PROJECT_ID}`);
    this.#t3 = t3;
    this.#brain = brain.manager;
    this.#brainModel = brain.foreground?.model ?? brain.model;
    this.#brainProvider = brain.foreground?.provider ?? BRAIN_PROVIDER;
    this.#brainCapabilities = brainCapabilitiesFor(this.#brainProvider, this.#brainModel);
    this.#generationDriver = generationDriver;
  }

  brainCapabilities(): BrainCapabilities {
    return this.#brainCapabilities;
  }

  create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
    options?: { trustTier?: TrustTier },
  ): Promise<OperatorContract> {
    if (this.#generationDriver(voiceSessionId, threadGeneration) !== "brain") {
      if (options?.trustTier === "external_phone") {
        return Promise.reject(
          new OperatorBackendError("external_phone sessions require the Brain operator"),
        );
      }
      return this.#t3.create(voiceSessionId, threadGeneration, model, runtimeMode, options);
    }
    const effort = this.#resolveBrainEffort(model.options);
    const brainModel: OperatorModelSelection = {
      instanceId: this.#brainProvider,
      model: this.#brainModel,
      options: effort !== undefined ? [{ id: "reasoningEffort", value: effort }] : [],
    };
    // Without a credential the thread still opens; each prompt is then rejected as unavailable.
    return this.#brain.create(voiceSessionId, threadGeneration, brainModel, runtimeMode, options);
  }

  #resolveBrainEffort(options: OperatorModelSelection["options"]): string | undefined {
    const capability = this.#brainCapabilities.effort;
    if (!capability) return undefined;
    const resolved = resolveBrainEffort(options, capability);
    // Fireworks always requires a valid reasoning_effort; Codex preserves omitted effort when
    // none was supplied, and falls back to its catalog default when an unsupported effort was.
    if (this.#brainProvider === FOREGROUND_PROVIDER || resolved.hasOption) return resolved.value;
    return undefined;
  }

  bind(target: OperatorTarget): Promise<OperatorContract> {
    return this.#for(target).bind(target);
  }

  deleteTarget(target: OperatorTarget): Promise<OperatorDeletionResult> {
    return this.#for(target).deleteTarget(target);
  }

  discard(operator: OperatorContract): Promise<void> {
    return this.#for(operator.target).discard(operator);
  }

  settleWhenIdle(target: OperatorTarget): void {
    this.#for(target).settleWhenIdle(target);
  }

  /** Settings choose T3 models; the brain's model comes from the daemon's environment. */
  catalog(search?: string): Promise<OperatorCatalog> {
    return this.#t3.catalog(search);
  }

  threadModel(threadId: string, choice?: OperatorModelChoice): Promise<OperatorModelChoice> {
    if (!this.#t3.threadModel)
      return Promise.reject(new OperatorBackendError("No configurable operator thread"));
    return this.#t3.threadModel(threadId, choice);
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

  /** Available while either driver is, so brain work is not held for T3. */
  availability(): OperatorAvailability {
    return this.#aggregate(this.#t3.availability?.() ?? { status: "available" });
  }

  availabilitySnapshot(): OperatorAvailability | undefined {
    const t3 = this.#t3.availabilitySnapshot?.();
    return t3 && this.#aggregate(t3);
  }

  #aggregate(t3: OperatorAvailability): OperatorAvailability {
    if (t3.status === "available") return t3;
    const brain = this.#brain.availability();
    return brain.status === "available" ? brain : t3;
  }

  /** A held request can only run on the driver that would create its thread. */
  async probeGeneration(voiceSessionId: string, threadGeneration: number): Promise<void> {
    if (this.#generationDriver(voiceSessionId, threadGeneration) === "brain")
      return this.#brain.probe(
        undefined,
        this.boundProvider?.(voiceSessionId, threadGeneration) ?? this.#brainProvider,
      );
    await this.#t3.probe?.();
  }

  async probe(): Promise<void> {
    try {
      await this.#t3.probe?.();
    } catch (error) {
      // T3 is down; queued work may still be for the brain.
      await this.#brain.probe(undefined, this.#brainProvider).catch(() => Promise.reject(error));
    }
  }

  async close(): Promise<void> {
    await Promise.all([this.#t3.close?.(), this.#brain.close()]);
  }

  #for(target: Pick<OperatorTarget, "projectId">): OperatorManagerContract {
    return driverOf(target) === "brain" ? this.#brain : this.#t3;
  }
}
