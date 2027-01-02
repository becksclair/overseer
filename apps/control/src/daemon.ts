import { PictureSettingsStore } from "./picture-settings.ts";
import { whatsappServer, startWhatsAppSubscriptions } from "./whatsapp-awareness.ts";
import { PhoneRecordings } from "./phone-recordings.ts";
import { WhatsAppAudioReader } from "./whatsapp-audio.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { controlAdmin } from "./control-auth.ts";
import { personaLanguage } from "@overseer/personas";
import {
  DEFAULT_VOICE_LOCALE,
  androidEnrollmentQrSchema,
  normalizeConnectorEventsOrigin,
  type VoiceLocale,
} from "@overseer/protocol";
import { publishDesktopInstance } from "@overseer/protocol/desktop-instance";
import {
  type UsageObserver,
  createAnswerMatcher,
  createAnswerPicker,
  createTandemPicker,
  createPurchaseJudge,
  createRuleChangeJudge,
  createOpenAiCheck,
  createToolIntentJudge,
  createBackgroundJudge,
  createCodeEar,
  createDictationTranscriber,
  createCodeJudge,
  createLastWordsJudge,
  createPromiseJudge,
  createDecisionsClassifier,
  createOpenTurnJudge,
  createQuietJudge,
  createPassphraseSpeller,
  createScreenJudge,
  createEntryJudges,
  createJobJudge,
  createNarrationJudge,
  createCallEndJudge,
  createPhoneMenuJudge,
  createHangupJudge,
  createCheckJudge,
  createHeardJudge,
  createRegisterJudge,
  createReplyJudge,
  createWatchTriage,
  createWhatsAppReplyJudge,
  createErrandJudge,
  OPENAI_LIVE_MODEL,
  OpenAiLiveGateway,
  resolveLiveAudioControlFlags,
} from "@overseer/provider-openai";
import { readAloudWithOpenAi } from "@overseer/provider-openai/read-aloud";
import { translateWithOpenAi } from "@overseer/provider-openai/translation";
import { generateOpenAiVoicePreview } from "@overseer/provider-openai/voice-preview";
import projectPackage from "../../../package.json";
import { withoutCredentialsIn, withoutCredentialsListed } from "./kept-for-owner.ts";
import { localBrowse } from "./objective-browse.ts";
import { Ledger } from "./ledger.ts";
import { clockIn, OwnerClock } from "./owner-clock.ts";
import { describeCovered } from "./said-elsewhere.ts";
import { priceVoiceUsage } from "./usage-pricing.ts";
import { resolveUsageVoiceSessionId } from "./usage-store.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import {
  createAppointmentChangeReader,
  createAppointmentReader,
  createBookingReader,
  createEarlierEntryReader,
} from "./booking-reader.ts";
import type { CallReader } from "./brain-reply.ts";
import {
  createCallSummarizer,
  createCallWorkWriter,
  createIncomingCallReader,
} from "./call-summary.ts";
import { createCallBackReader } from "./callback-reader.ts";
import { BusinessCallModels } from "./business-calls.ts";
import type { ModelAvailability } from "./worker-profiles.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { NodeReplWorkerPool } from "./node-repl-worker.ts";
import { WorkGraphProjector, type WorkGraphCodingThreadStatus } from "./work-graph.ts";
import { PluginAutoUpdater } from "./plugin-auto-update.ts";
import { PluginManager } from "./plugin-manager.ts";
import { recoverInterruptedReplacements } from "./plugin-marketplace.ts";
import { ConnectorEventDispatcher } from "./connector-event-dispatcher.ts";
import { ConnectorEventManager } from "./connector-event-manager.ts";
import { OnePasswordSecretPlane } from "./onepassword-secrets.ts";
import { PhoneCallLearningStore } from "./phone-call-learning.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { createDaemonPreCallSources } from "./outbound-errand.ts";
import { configureObsidianBusinessStore, type ObsidianBusinessStore } from "./obsidian-business.ts";
import { configurePersonalReferenceRead } from "./personal-reference-tool.ts";
import { cardLanguage } from "./card-language.ts";
import { configureNowFollowupWrite } from "./now-followup-tool.ts";
import {
  createBrainPersonalLookupRunner,
  createPersonalLookupSubagent,
} from "./personal-lookup-subagent.ts";
import { createPublicWebVerifyBinding, type WebAddresses } from "./public-web-verify.ts";
import {
  createFixtureLookupRunner,
  createFixtureLookupSources,
  createFixturePhoneCalendarBinding,
  createFixturePublicWebVerifyBinding,
  createPhoneToolsTelemetryWriter,
  loadPhoneToolsFixture,
  observePhoneToolBinding,
  type PhoneToolsFixture,
} from "./phone-selftest-fixture.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { LEARNING_EXECUTOR } from "./learning-executor.ts";
import { configureDaemonLearning, daemonLearningExecutors } from "./learning/daemon.ts";
import { currentOwner } from "./routine-transcripts.ts";
import { hindsightProfile, linuxHindsightProfile } from "./hindsight-profile.ts";
import { configureHindsight, offersMemory, startLedgerCapture } from "./hindsight-daemon.ts";
import { connectedReads } from "./connected-reads.ts";
import { ownerFiles } from "./owner-reads.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import {
  configureFastmailRead,
  configureGmailLabelRead,
  configureGoogleCalendarRead,
  configureGoogleContactsRead,
  configureGoogleDriveRead,
  configurePhoneCalendarTools,
} from "./personal-read-startup.ts";
import { reserveControlListener, type AuthPrincipal } from "./service.ts";
import { loadLiveContextFixture, type LiveContextFixture } from "./live-context-briefing.ts";
import { createOperatorRuntime } from "./runtime.ts";
import type { QuietPrepBrain, QuietPrepFallback } from "./quiet-prep.ts";
import { brainBackgroundReads } from "./brain-background-reads.ts";
import { QuietPrepFailovers } from "./quiet-prep-failover.ts";
import { describeSaves } from "./standing-instructions.ts";
import { subagentsConfigFromEnvironment } from "./subagents-config.ts";
import { OpenAiChecks } from "./openai-checks.ts";
import { createVisionLane } from "./vision-lane.ts";
import { createVideoReader } from "./video-reader.ts";
import { watchVideo } from "./watch-video.ts";
import { CameraSessions, createCameraExaminer } from "./camera-sessions.ts";
import { LookRayPlacesResolver } from "./look-ray-places.ts";
import { configuredPlaceSearch } from "./phone-places.ts";
import { isWithheldFromMemory } from "./private-memory.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { defaultBrowser } from "./default-browser.ts";
import { createSkyDesktop, openInstalledApp } from "./sky-desktop.ts";
import { openFinderFiles } from "./finder-files.ts";
import { createDesktopPreview } from "./desktop-preview.ts";
import { desktopStatusEvidence, desktopTelemetry } from "./desktop-telemetry.ts";
import { note, protectText } from "./diagnostic-note.ts";
import { noteBrain, notedJudgeFetch, noteLive } from "./diagnostic-sources.ts";
import { openDiagnostics } from "./diagnostics.ts";
import { desktopWindowObservation } from "./mac-window-observation.ts";
import { skyCuaClient, sweepSkyCuaObservations } from "./sky-cua-client.ts";
import { codingWorkerTarget, createCodingWorkerLane, releaseCodingWorkers } from "./worker-lane.ts";
import { watchWrittenFiles } from "./written-files.ts";
import {
  controlListener,
  personalReferenceVault,
  phoneErrandVault,
  StartupError,
} from "./daemon-config.ts";
import { overseerLedgerPath } from "./project-directory.ts";
import { LazyT3OperatorManager } from "./t3-operator-manager.ts";
import {
  anthropicBrainKeyFromEnvironment,
  anthropicFromEnvironment,
  brainFromEnvironment,
  chatFromEnvironment,
  chatLaneFromEnvironment,
  DEFAULT_BRAIN_MODEL,
  fireworksKeyFromEnvironment,
  fireworksServiceTierFromEnvironment,
  OperatorDrivers,
  ollamaCloudFromEnvironment,
} from "./operator-drivers.ts";
import { onLegChanged } from "./leg-changes.ts";
import { LANES } from "./operator-lanes.ts";
import { canComeBack, conversationOf } from "./script-sessions.ts";
import { brainPointerIndex, refreshOpenPointers } from "./context-pointer-sources.ts";
import { PhoneAppointments } from "./phone-appointments.ts";
import { PhoneReadings } from "./phone-readings.ts";
import { PhoneContacts } from "./phone-contacts.ts";
import { PhoneFiles } from "./phone-files.ts";
import { PhoneTexts } from "./phone-texts.ts";
import {
  fcmPhoneAppointments,
  fcmPhoneRefresh,
  fcmPhoneFiles,
  fcmPhoneTexts,
  fcmHandoffPush,
  fcmPhoneInboxPush,
  fcmPhoneLineWakePush,
} from "./handoff-push.ts";
import { resolveControlToken } from "./control-token.ts";
import {
  ANTHROPIC_PROVIDER,
  anthropicAmbientSettings,
  anthropicCatalog,
  assertLoopback,
  BRAIN_PROVIDER,
  brainCatalog,
  type BrainUsageEvent,
  OLLAMA_CLOUD_PROVIDER,
  ollamaCloudAmbientSettings,
  ollamaCloudCatalog,
  fireworksKeyReader,
} from "@overseer/brain-operator";
import type { OperatorLane, OperatorToolBinding } from "@overseer/operator-contract";
import { OperatorUnavailableError } from "@overseer/operator-contract";
import {
  canonicalEnrollmentOrigin,
  daemonAddresses,
  detectEnrollmentOrigin,
  enrollmentTicketRequest,
  generatedEnrollmentLabel,
  parseEnrollmentQrArgs,
  renderEnrollmentQr,
} from "./enrollment-qr.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new StartupError(`${name} is required. Set it in the environment and restart.`);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codingJobStateToGraphStatus(state: string): WorkGraphCodingThreadStatus {
  switch (state) {
    case "launching":
      return "pending";
    case "open":
      return "running";
    case "cancelling":
      return "cancelled";
    case "manual":
      return "blocked";
    default:
      return "completed";
  }
}

/** Applies `~/.overseer/daemon.env` under any variable the environment already sets. */
async function loadDaemonEnv(): Promise<NodeJS.ProcessEnv> {
  const memory: NodeJS.ProcessEnv = {};
  try {
    const values = parseEnv(await readFile(join(homedir(), ".overseer", "daemon.env"), "utf8"));
    for (const [name, value] of Object.entries(values)) {
      // Keep profile-specific grants out of process.env and any child processes.
      if (name.startsWith("OVERSEER_HINDSIGHT_")) {
        memory[name] = value;
        continue;
      }
      // These describe one launch. Children must not inherit them.
      if (name === "OVERSEER_PRIMARY_HOST" || name === "OVERSEER_DESKTOP_INSTANCE") continue;
      // Finder supplies a minimal PATH; allow a configured PATH to locate daemon tools.
      if (value !== undefined && (name === "PATH" || process.env[name] === undefined))
        process.env[name] = value;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return memory;
}

/** The desktop app waits a little longer than this, and than what `onStopDelayed` adds. */
const DESKTOP_STOP_MS = 3_000;

export async function runDaemon(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--brain-sign-in") {
    // Before the daemon's signal handlers, so Ctrl-C cancels the sign-in and its cleanup runs.
    await loadDaemonEnv();
    await import("./brain-sign-in.ts");
    return;
  }
  const desktopOwned = args.length === 1 && args[0] === "--desktop-owned";
  const desktopInstance = process.env.OVERSEER_DESKTOP_INSTANCE;
  delete process.env.OVERSEER_DESKTOP_INSTANCE;
  const primaryHost = process.env.OVERSEER_PRIMARY_HOST;
  delete process.env.OVERSEER_PRIMARY_HOST;
  const signIn = args.length === 1 && args[0] === "--t3-sign-in";
  let close: (() => Promise<void>) | undefined;
  let stopping = false;
  let guard: ReturnType<typeof setTimeout> | undefined;
  // T3 or a client can be unresponsive while an active session is shutting down.
  const exitWithin = (ms: number) => {
    if (!desktopOwned) return;
    clearTimeout(guard);
    guard = setTimeout(() => process.exit(0), ms);
    guard.unref();
  };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    exitWithin(DESKTOP_STOP_MS);
    try {
      await close?.();
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (desktopOwned) {
    // Electron owns the write end. EOF also covers crashes and SIGKILL during startup.
    process.stdin.once("end", stop);
    process.stdin.once("error", stop);
    process.stdin.resume();
  }
  const installedMemory = desktopOwned || signIn ? await loadDaemonEnv() : {};
  if (signIn) {
    await import("./t3-sign-in.ts");
    return;
  }
  const enrollmentQr = desktopOwned ? undefined : parseEnrollmentQrArgs(args);
  const address = controlListener(process.env);
  let listener: ReturnType<typeof reserveControlListener>;
  try {
    listener = reserveControlListener(address);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    throw new StartupError(
      `Port ${address.port} is already in use. Check for a running overseerd.`,
      {
        cause: error,
      },
    );
  }
  try {
    close = await startDaemon(
      listener,
      enrollmentQr,
      desktopOwned && (process.platform === "darwin" || process.platform === "linux"),
      installedMemory,
      (ms) => exitWithin(ms + DESKTOP_STOP_MS),
      desktopInstance,
      primaryHost,
    );
  } catch (error) {
    listener.stop(true);
    throw error;
  }
}

async function startDaemon(
  listener: ReturnType<typeof reserveControlListener>,
  enrollmentQr: ReturnType<typeof parseEnrollmentQrArgs>,
  macAppOwned: boolean,
  installedMemory: NodeJS.ProcessEnv,
  onStopDelayed: (ms: number) => void,
  desktopInstance?: string,
  primaryHost?: string,
) {
  const selection = process.env.OVERSEER_BRAIN_RULE;
  let brainRule: string | undefined;
  if (selection !== undefined) {
    const { readBrainRule } = await import("./portable-rule.ts");
    brainRule = await readBrainRule(selection).catch(() => {
      throw new StartupError("Invalid OVERSEER_BRAIN_RULE snapshot.");
    });
  }
  const portableReadConfig = process.env.OVERSEER_PORTABLE_READ_CONFIG;
  const portableMcp =
    portableReadConfig === undefined ? undefined : await import("./portable-mcp-startup.ts");
  const portableSelection = await portableMcp
    ?.readPortableMcpSelection(portableReadConfig)
    .catch((error: unknown) => {
      throw new StartupError(errorMessage(error), { cause: error });
    });
  // Opt-in only: owner-named private files, refused at startup when unsafe or invalid.
  let fastmailRead: ReturnType<typeof configureFastmailRead>;
  let googleCalendarRead: ReturnType<typeof configureGoogleCalendarRead>;
  let googleContactsRead: ReturnType<typeof configureGoogleContactsRead>;
  let googleDriveRead: ReturnType<typeof configureGoogleDriveRead>;
  let gmailLabelRead: ReturnType<typeof configureGmailLabelRead>;
  let phoneCalendarStartup: ReturnType<typeof configurePhoneCalendarTools>;
  try {
    fastmailRead = configureFastmailRead(process.env);
    googleCalendarRead = configureGoogleCalendarRead(process.env);
    googleContactsRead = configureGoogleContactsRead(process.env);
    googleDriveRead = configureGoogleDriveRead(process.env);
    gmailLabelRead = configureGmailLabelRead(process.env);
    phoneCalendarStartup = configurePhoneCalendarTools(process.env);
  } catch (error) {
    throw new StartupError(errorMessage(error), { cause: error });
  }
  if (fastmailRead) console.log("The Brain can search subjects in the selected Fastmail mailbox");
  if (googleCalendarRead)
    console.log("Typed chat can list upcoming events in the selected Google calendar");
  if (googleContactsRead)
    console.log("The Brain can look up names within the selected Google contact group");
  if (googleDriveRead)
    console.log("The Brain can check when the selected Google Doc was last modified");
  if (gmailLabelRead) console.log("The Brain can count messages with the selected Gmail label");
  let obsidian: Awaited<ReturnType<typeof configureObsidianRead>>;
  let dashboard: Awaited<ReturnType<typeof configureObsidianRead>>;
  const errandVault = phoneErrandVault(process.env);
  let businesses: ObsidianBusinessStore | undefined;
  let personalReference: Awaited<ReturnType<typeof configurePersonalReferenceRead>>;
  let nowFollowup: Awaited<ReturnType<typeof configureNowFollowupWrite>>;
  const phoneToolsFixturePath = process.env.OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE;
  let phoneToolsFixture: PhoneToolsFixture | undefined;
  if (phoneToolsFixturePath) {
    try {
      phoneToolsFixture = await loadPhoneToolsFixture(phoneToolsFixturePath);
    } catch (error) {
      throw new StartupError(
        `Invalid OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: ${errorMessage(error)}`,
        {
          cause: error,
        },
      );
    }
  }
  const liveContextFixturePath =
    process.env.OVERSEER_SELFTEST_LIVE_CONTEXT_FIXTURE?.trim() || undefined;
  let liveContextFixture: LiveContextFixture | undefined;
  if (liveContextFixturePath) {
    try {
      liveContextFixture = await loadLiveContextFixture(liveContextFixturePath);
    } catch (error) {
      throw new StartupError(
        `Invalid OVERSEER_SELFTEST_LIVE_CONTEXT_FIXTURE: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
  // Check all routes before T3 or any ledger migration that would prevent a rollback.
  const subagents = await subagentsConfigFromEnvironment(process.env, async () => ({
    providers: [
      ...brainCatalog().providers,
      ...ollamaCloudCatalog().providers,
      ...anthropicCatalog().providers,
    ],
  })).catch((error: unknown) => {
    throw new StartupError(errorMessage(error), { cause: error });
  });
  const allowFireworksPluginRoute = subagents?.plugin?.model.instanceId === "fireworks";
  const validatedFireworksKeyFile = fireworksKeyFromEnvironment(
    process.env,
    allowFireworksPluginRoute,
  );
  anthropicBrainKeyFromEnvironment(process.env);
  const openAiApiKey = required("OPENAI_API_KEY");
  const brainBaseUrl = process.env.OVERSEER_BRAIN_BASE_URL;
  if (brainBaseUrl) {
    try {
      assertLoopback(brainBaseUrl);
    } catch (error) {
      throw new StartupError(errorMessage(error), { cause: error });
    }
  }
  const eventsAllowLoopback = process.env.OVERSEER_EVENTS_ALLOW_LOOPBACK === "1";
  let eventsOrigin: string | undefined;
  try {
    eventsOrigin = normalizeConnectorEventsOrigin(process.env.OVERSEER_EVENTS_ORIGIN, {
      allowLoopback: eventsAllowLoopback,
    });
  } catch (error) {
    throw new StartupError(errorMessage(error), { cause: error });
  }

  // Prepare each selected API-key manager once. Codex shares the transcript-backed brain below.
  let recordBrainUsage: ((event: BrainUsageEvent) => void) | undefined;
  const onBrainUsage = (event: BrainUsageEvent) => {
    try {
      recordBrainUsage?.(event);
    } catch (error) {
      console.error("Usage event could not be recorded", errorMessage(error));
    }
  };
  const quietPrepRoutes: Array<{ close(): Promise<void> }> = [];
  const prepareQuietPrep = async (provider: string, lead: string) => {
    if (provider === OLLAMA_CLOUD_PROVIDER) {
      const ollama = ollamaCloudFromEnvironment(process.env, onBrainUsage);
      quietPrepRoutes.push(ollama);
      console.log(`${lead} conversation excerpts to Ollama Cloud (ollama.com)`);
      return ollama;
    }
    if (provider === ANTHROPIC_PROVIDER) {
      // Selected deliberately, so its key file is required and checked now, and again at each send.
      const anthropic = anthropicFromEnvironment(process.env, onBrainUsage);
      quietPrepRoutes.push(anthropic);
      await anthropic.probe().catch((error: unknown) => {
        throw error instanceof OperatorUnavailableError
          ? new Error(`OVERSEER_ANTHROPIC_CREDENTIALS is not usable (${error.reason})`)
          : error;
      });
      console.log(
        `${lead} conversation excerpts to Anthropic (api.anthropic.com), billed to the key in OVERSEER_ANTHROPIC_CREDENTIALS`,
      );
      return anthropic;
    }
    return undefined;
  };
  const closeQuietPrepRoutes = () =>
    Promise.allSettled(quietPrepRoutes.splice(0).map((route) => route.close()));
  const quietPrep = subagents?.quietPrep;
  let primaryBrain: QuietPrepBrain | undefined;
  let fallbackBrain: QuietPrepBrain | undefined;
  try {
    if (quietPrep) {
      const { model, fallback } = quietPrep;
      primaryBrain = await prepareQuietPrep(model.instanceId, "quietPrep sends");
      if (fallback) {
        // Both recipients are disclosed; the brain alone is otherwise not announced.
        if (model.instanceId === BRAIN_PROVIDER)
          console.log("quietPrep sends conversation excerpts to the brain");
        const lead = "When its first provider refuses before sending, quietPrep sends";
        if (fallback.model.instanceId === BRAIN_PROVIDER)
          console.log(`${lead} conversation excerpts to the brain`);
        fallbackBrain = await prepareQuietPrep(fallback.model.instanceId, lead);
      }
    }
  } catch (error) {
    await closeQuietPrepRoutes();
    throw new StartupError(errorMessage(error), { cause: error });
  }

  // Decided before the ledger opens, and after what stops a start, so that a start that fails says
  // only why it failed.
  const chatLane = await chatLaneFromEnvironment(process.env);
  if (chatLane.problem)
    console.error(
      "Chat configuration",
      chatLane.canChoose
        ? `The Brain's model answers typed chat until another one is picked in Settings: ${chatLane.problem}`
        : `The chat lane is off: ${chatLane.problem}`,
    );
  else if (chatLane.model) {
    const { model, options } = chatLane.model;
    console.log(`The chat lane is on and begins with ${model} at ${options[0]!.value} effort`);
  }

  const ledgerPath = await overseerLedgerPath(process.env, macAppOwned);
  const owningInstance = macAppOwned ? desktopInstance : undefined;
  const memoryProfile =
    process.platform === "darwin"
      ? hindsightProfile(ledgerPath, owningInstance)
      : linuxHindsightProfile(ledgerPath, owningInstance, primaryHost);
  const operatorWorkspace =
    process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator");
  const t3Operators = new LazyT3OperatorManager({
    credentialPath: process.env.OVERSEER_T3_CREDENTIAL,
    origin: process.env.OVERSEER_T3_ORIGIN,
    projectId: process.env.OVERSEER_T3_PROJECT_ID,
    workspaceRoot: operatorWorkspace,
    onError: (error) =>
      console.error("T3 operator background operation failed", errorMessage(error)),
  });
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const ledger = new Ledger(ledgerPath);
  if (ledger.conversationMove.error)
    console.error(
      "Sessions were not joined into the main conversation. Overseer works as before, each session on its own, and tries again at the next start:",
      errorMessage(ledger.conversationMove.error),
    );
  if (ledger.conversationMove.unreadableSessions)
    console.error(
      "These sessions joined the main conversation, but their events cannot be read there:",
      ledger.conversationMove.unreadableSessions,
    );
  for (const { sessionId, reason } of ledger.retireLegacyOperators())
    console.warn(
      "Legacy T3 session quarantined. Start a new session. Migration is blocked",
      reason,
      { sessionId },
    );
  recordBrainUsage = (event) => {
    const voiceSessionId =
      event.usageCall?.voiceSessionId ??
      resolveUsageVoiceSessionId(
        event.threadId,
        (agentId) => ledger.subagents.get(agentId)?.voiceSessionId,
      );
    ledger.usage.recordLlmUsage({
      logicalCallId: event.usageCall?.logicalCallId,
      requestId: event.requestId,
      reportedCostUsd: event.reportedCostUsd,
      voiceSessionId,
      threadId: event.threadId,
      surface: event.surface,
      provider: event.provider,
      model: event.model,
      servedModel: event.servedModel,
      serviceTier: event.serviceTier,
      providerSessionId: event.providerSessionId,
      inputTokens: event.inputTokens,
      cachedInputTokens: event.cachedInputTokens,
      cacheWriteTokens: event.cacheWriteTokens,
      outputTokens: event.outputTokens,
      reasoningTokens: event.reasoningTokens,
      totalTokens: event.totalTokens,
      stopReason: event.stopReason,
      aborted: event.aborted,
      failed: event.failed,
      createdAt: event.timestamp,
    });
    const worker = event.surface === "subagent" && event.threadId.slice("subagent:".length);
    if (worker && event.reportedServiceTier)
      brainSubagents.results.noteTier(worker, event.reportedServiceTier);
    if (voiceSessionId) {
      businessCalls.note(voiceSessionId, event);
      voice?.broadcastCallCostUpdated(voiceSessionId, event.usageCall?.logicalCallId);
    }
  };
  const appOwnsDaemon = macAppOwned && !!desktopInstance;
  // Without an app that started it, one that connects from this computer learns this by itself.
  const localDesktop =
    process.platform === "darwin" || process.platform === "linux"
      ? (desktopInstance ?? crypto.randomUUID())
      : undefined;
  const browser = localDesktop ? defaultBrowser() : undefined;
  const openBrowser = async () => {
    const id = browser?.();
    return id !== undefined && (await openInstalledApp(id));
  };
  const diagnostics = openDiagnostics({
    ledgerPath,
    environment: process.env,
    macApp: appOwnsDaemon,
    version: projectPackage.version,
  });
  // Strictly RAM-only per-session rings backing Kate's Analysis Mode inspector tools.
  const flightRecorder = new SessionFlightRecorder({
    environment: process.env,
    resolveUnscopedSession: () => voice?.singleActiveOpenAiSessionId(),
  });
  const spatialTrace = new SpatialTraceRing();
  if (memoryProfile === "production" && liveContextFixture) {
    throw new StartupError(
      "Remove OVERSEER_SELFTEST_LIVE_CONTEXT_FIXTURE from the installed app's launch environment.",
    );
  }
  const hindsight = configureHindsight(
    ledger.database,
    memoryProfile === "production" ? installedMemory : process.env,
    (message) => console.error("Hindsight configuration", message),
    memoryProfile,
  );
  const codingTarget = codingWorkerTarget(process.env, () =>
    console.error(
      "Coding workers need OVERSEER_CODING_PROJECT_ID, _INSTANCE_ID and _MODEL. Omit OVERSEER_CODING_REASONING_EFFORT or set it to high.",
    ),
  );
  const codingWorkers =
    codingTarget &&
    createCodingWorkerLane({
      ledger,
      host: t3Operators.codingWorkerHost(codingTarget),
      onError: (error) => console.error("Coding worker lane", errorMessage(error)),
      onEnded: (sessionId) => voice?.codingJobEnded(sessionId),
    });
  if (codingWorkers) void codingWorkers.start();
  else releaseCodingWorkers(ledger);
  const shutdown = new AbortController();
  const daemonLearning = configureDaemonLearning({
    env: process.env,
    productionOwner: memoryProfile === "production",
    runtimeLedgerPath: ledgerPath,
    signal: shutdown.signal,
    onError: (message) => console.error("Learning configuration", message),
  });
  const listLearnedProcedures = (): readonly string[] =>
    daemonLearning.procedureDiscovery?.list().map(({ name }) => name) ?? [];
  const deferredTools = new DeferredToolRegistry();
  let nodeRepl: Record<OperatorLane, NodeReplWorkerPool> | undefined;
  const workGraph = new WorkGraphProjector({
    getThreadGeneration: (sessionId) =>
      ledger.operatorGeneration(sessionId)?.threadGeneration ?? null,
    listPhoneErrands: (sessionId, generation) =>
      ledger.phoneErrands.listWorkItems(sessionId, generation),
    listForegroundTasks: (sessionId) => voice?.foregroundTasks(sessionId) ?? [],
    // The owner sees one session, whichever of its threads started a worker.
    listSubagents: (sessionId, threadGeneration) =>
      ledger
        .currentGenerations(sessionId)
        .flatMap((generation) =>
          ledger.subagents.listForSession(sessionId, {
            threadGeneration: generation,
            includeClosed: false,
          }),
        )
        .map((record) => ({
          agentId: record.agentId,
          taskName: record.taskName,
          status: record.status,
          threadGeneration,
          thread: record.threadGeneration,
          summary: record.summary ?? undefined,
          plugins: record.plugins,
          startedAt: record.createdAt,
          updatedAt: record.updatedAt,
          waitingReason: record.lastError ?? undefined,
        })),
    listCodingThreads: (sessionId) => {
      const generations = ledger.currentGenerations(sessionId);
      const rows = ledger.database
        .query<
          {
            job_id: string;
            namespace: string;
            project_id: string;
            model: string;
            thread_id: string | null;
            state: string;
            created_at: number;
          },
          [string, string | null]
        >(
          `SELECT job_id, namespace, project_id, model, thread_id, state, created_at
           FROM coding_worker_jobs
           WHERE session_id = ?1 AND state IN ('launching', 'open', 'cancelling')
             AND (?2 IS NULL OR thread_generation IN (SELECT value FROM json_each(?2)))
           ORDER BY created_at ASC`,
        )
        .all(sessionId, generations.length ? JSON.stringify(generations) : null);
      return rows.map((row) => ({
        threadId: row.thread_id ?? row.job_id,
        label: `${row.namespace} (${row.model})`,
        status: codingJobStateToGraphStatus(row.state),
        startedAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.created_at).toISOString(),
        metadata: { jobId: row.job_id, projectId: row.project_id },
      }));
    },
    listRoutineRuns: () => {
      const rows = ledger.database
        .query<
          {
            run_id: string;
            routine_id: string;
            title: string;
            state: "claimed" | "starting" | "running" | "indeterminate";
            due_at: number;
            claimed_at: number;
            started_at: number | null;
          },
          []
        >(
          `SELECT run_id, routine_id, title, state, due_at, claimed_at, started_at
           FROM routine_executions
           WHERE state IN ('claimed', 'starting', 'running', 'indeterminate')
           ORDER BY claimed_at ASC`,
        )
        .all();
      return rows.map((row) => ({
        runId: row.run_id,
        routineId: row.routine_id,
        title: row.title,
        state: row.state,
        dueAt: new Date(row.due_at).toISOString(),
        startedAt: new Date(row.started_at ?? row.claimed_at).toISOString(),
        updatedAt: new Date(row.started_at ?? row.claimed_at).toISOString(),
      }));
    },
    listPendingApprovals: (sessionId) => {
      const nowMs = Date.now();
      const rows = ledger.database
        .query<
          {
            approval_id: string;
            dispatch_id: string;
            rule_id: string;
            expires_at: number;
          },
          [string, number]
        >(
          `SELECT approval_id, dispatch_id, rule_id, expires_at
           FROM daemon_tool_approvals
           WHERE session_id = ? AND status = 'pending' AND expires_at > ?
           ORDER BY seq ASC`,
        )
        .all(sessionId, nowMs);
      const byId = new Map<
        string,
        ReturnType<NonNullable<typeof voice>["pendingApprovalNodes"]>[number]
      >();
      for (const row of rows) {
        const expiresIso = new Date(row.expires_at).toISOString();
        byId.set(row.approval_id, {
          approvalId: row.approval_id,
          title: `Approve action (${row.rule_id})`,
          waitingReason: "Waiting for owner approval",
          updatedAt: expiresIso,
          metadata: {
            dispatchId: row.dispatch_id,
            expiresAt: expiresIso,
          },
        });
      }
      for (const liveCard of voice?.pendingApprovalNodes(sessionId) ?? []) {
        if (!byId.has(liveCard.approvalId)) byId.set(liveCard.approvalId, liveCard);
      }
      return [...byId.values()];
    },
    listPendingDrafts: (sessionId) => {
      const nowMs = Date.now();
      const rows = ledger.database
        .query<
          {
            draft_id: string;
            dispatch_id: string;
            channel: string;
            recipient_name: string;
            subject: string | null;
            expires_at: number;
          },
          [string, number]
        >(
          `SELECT draft_id, dispatch_id, channel, recipient_name, subject, expires_at
           FROM daemon_drafts
           WHERE session_id = ? AND status = 'pending' AND expires_at > ?
           ORDER BY seq ASC`,
        )
        .all(sessionId, nowMs);
      return rows.map((row) => {
        const expiresIso = new Date(row.expires_at).toISOString();
        return {
          draftId: row.draft_id,
          title: row.subject ?? `Draft to ${row.recipient_name}`,
          channel: row.channel,
          recipientName: row.recipient_name,
          waitingReason: "Waiting for owner approval to send draft",
          updatedAt: expiresIso,
          metadata: {
            dispatchId: row.dispatch_id,
            expiresAt: expiresIso,
          },
        };
      });
    },
    listNodeRepls: (sessionId) =>
      LANES.flatMap((lane) => {
        // The tree has room for one in each lane. The newest is that of the call that is up.
        const status = nodeRepl?.[lane]
          .listStatuses()
          .findLast((one) => one.running && conversationOf(one.sessionId) === sessionId);
        if (!status) return [];
        const thread = ledger.operatorGeneration(sessionId, lane)?.threadGeneration;
        return {
          running: true,
          ...(thread !== undefined && { thread }),
          ...(status.activeCallTitle ? { activeCallTitle: status.activeCallTitle } : {}),
          ...(status.startedAt ? { startedAt: status.startedAt } : {}),
          updatedAt: status.lastUsedAt ?? status.startedAt ?? new Date().toISOString(),
          metadata: { pid: status.pid, turnCount: status.turnCount },
        };
      }),
  });
  const newNodeRepl = (lane: OperatorLane) =>
    new NodeReplWorkerPool({
      staysOpen: (key) => canComeBack(ledger, key),
      savedIn: join(dirname(ledgerPath), "js-variables", lane),
      resetAt: (key) => ledger.conversation.clearedThrough(key),
      onStatusChange: (status) => workGraph.markDirty(conversationOf(status.sessionId)),
    });
  const nodeRepls = { work: newNodeRepl("work"), chat: newNodeRepl("chat") };
  const deleteUnusedVariables = () => LANES.forEach((lane) => nodeRepls[lane].deleteUnused());
  deleteUnusedVariables();
  onLegChanged(ledger.database, (_, change) => {
    // It is told inside of the change, which may yet be undone.
    if (change === "removed") queueMicrotask(deleteUnusedVariables);
  });
  /** For her workers, and for the runs that she starts by herself. */
  const helperRepl = new NodeReplWorkerPool();
  nodeRepl = nodeRepls;
  let allowPointerIndex: ((sessionId: string) => boolean) | undefined;
  let isThreadAtRest: ((threadId: string) => boolean) | undefined;
  const savedOperatorOptions = () => ledger.defaultSettings().settings.operator.options;
  const ownerClock = new OwnerClock();
  const brain = brainFromEnvironment(
    process.env,
    ledger.brainTranscripts.transcripts,
    ledger.routineTranscripts.transcripts,
    (sessionId, personaId) => ledger.personaSnapshot(sessionId, personaId),
    brainRule,
    daemonLearning.offersProcedures,
    noteBrain,
    true,
    allowFireworksPluginRoute,
    onBrainUsage,
    nodeRepls.work.available,
    (threadId) => {
      const index = brainPointerIndex(ledger, threadId, (id) => allowPointerIndex?.(id) === true);
      return {
        ...index,
        // Compaction drops worker results together with the pointers, so both are told again.
        reset() {
          index.reset();
          const slash = threadId.lastIndexOf("/");
          const sessionId = threadId.slice(0, slash);
          const other = ledger.otherGeneration(sessionId, Number(threadId.slice(slash + 1)));
          brainSubagents.forgetTold(
            threadId,
            other === undefined ? undefined : brainThreadId(sessionId, other),
          );
        },
      };
    },
    savedOperatorOptions,
    ownerClock,
    (requests) => describeSaves(ledger.database, requests, clockIn(ownerClock.timeZone)),
    offersMemory(ledger, hindsight),
    (threadId, until) =>
      describeCovered(
        ledger.database,
        threadId,
        until,
        clockIn(ownerClock.timeZone),
        (id) => allowPointerIndex?.(id) === true,
      ),
    (threadId) => isThreadAtRest?.(threadId) === true,
    daemonLearning.procedureDiscovery?.inView,
  );
  // Any subagent left running from a prior crashed/restarted daemon is marked interrupted;
  // idle/completed subagents survive restart and rehydrate lazily on send_input.
  ledger.subagents.abandonUnsettled();
  refreshOpenPointers(ledger);
  const onePassword = new OnePasswordSecretPlane({
    configPath: join(dirname(ledgerPath), "onepassword.json"),
    defaultTokenPath: join(dirname(ledgerPath), "1password-sa.token"),
    protectSecret: (secret) => {
      protectText(secret);
      flightRecorder.protect(secret);
    },
  });
  /** Read for every use, because the owner can switch 1Password on and off in Settings. */
  const savedLogins = () =>
    onePassword.hasForegroundToolsConfigured() ? onePassword.savedLogins() : undefined;
  // Sky CUA on a Mac refuses to write in a password field and does not report a page's address.
  const desktopLogins = () => (process.platform === "linux" ? savedLogins() : undefined);
  await onePassword.loadConfig().catch((error: unknown) => {
    console.error("1Password configuration", errorMessage(error));
  });
  const phoneLinePassphrase = new PhoneLinePassphraseStore(dirname(ledgerPath));
  const phoneLineControl = new PhoneLineControlBridge({
    ...(process.env.OVERSEER_PHONE_LINE_DEVICE_ID?.trim()
      ? { authorizedDeviceId: process.env.OVERSEER_PHONE_LINE_DEVICE_ID.trim() }
      : {}),
    onError: (error) => console.error("Phone-line control", errorMessage(error)),
  });
  const phoneLineAdapter = phoneLineControl.asPhoneCallControlAdapter();
  const phoneDataScrubber = (text: string) => phoneLinePassphrase.scrubPassphrase(text);
  const phoneToolsTelemetry = createPhoneToolsTelemetryWriter(
    process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG,
    phoneDataScrubber,
  );
  const pluginStateDir = join(dirname(ledgerPath), "plugin-state");
  const pluginGrants = new PortableMcpGrants(ledger.database);
  await recoverInterruptedReplacements(
    join(homedir(), ".overseer", "plugins"),
    ledger.plugins,
  ).catch((error: unknown) =>
    console.error("Could not restore an interrupted plugin update:", errorMessage(error)),
  );
  const pluginMcpPool = new PortableMcpPool({
    grants: pluginGrants,
    stateStore: ledger.plugins,
    stateDirectory: pluginStateDir,
    secretPlane: onePassword,
    eventCache: ledger.connectorEvents,
    onReachabilityChange: () => void notifyPluginsChanged?.(),
    protectSecret: (secret) => {
      protectText(secret);
      flightRecorder.protect(secret);
    },
  });
  const defaultPluginModel =
    subagents?.plugin?.model ??
    (brain.foreground
      ? {
          instanceId: brain.foreground.provider,
          model: brain.foreground.model,
          options: [{ id: "reasoningEffort", value: "high" }],
        }
      : { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] });
  const defaultGeneralSubagentModel = brain.foreground
    ? {
        instanceId: brain.foreground.provider,
        model: brain.foreground.model,
        options: [{ id: "reasoningEffort", value: "high" }],
      }
    : { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] };
  /** Reads a finished call: its recap and the appointment it settled. */
  const afterCallModel = brain.foreground
    ? {
        instanceId: brain.foreground.provider,
        model: brain.foreground.model,
        options: [{ id: "reasoningEffort", value: "low" }],
      }
    : { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] };
  const unavailable: ModelAvailability = ({ instanceId, model }) =>
    brain.manager
      .unavailable(instanceId, model, AbortSignal.timeout(10_000))
      .catch(() => "unreachable" as const);
  const phoneReadings = new PhoneReadings(
    ledger.database,
    (id) => phoneLineControl.deviceRole(id) !== "full_line",
    process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmPhoneRefresh(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
  );
  const phoneAppointments = new PhoneAppointments(
    ledger.database,
    phoneReadings.calendarPhones,
    process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmPhoneAppointments(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
  );
  const phoneFiles = new PhoneFiles(
    ledger.database,
    (id) => phoneLineControl.deviceRole(id) === "full_line",
    process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmPhoneFiles(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
  );
  const brainSubagents = new BrainSubagentCoordinator({
    ...(helperRepl.available && { nodeRepl: helperRepl }),
    brain: brain.manager,
    ...(daemonLearning.enabled && { procedures: daemonLearning.procedureDiscovery }),
    ...(!phoneToolsFixture && { placeSearch: configuredPlaceSearch() }),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool: pluginMcpPool,
    cameraSource: (sessionId) => {
      if (!camera.isOn(sessionId) && !voice?.activeOpenAiProviderSessionId(sessionId))
        return undefined;
      return { share: camera.nativeShare(sessionId) };
    },
    stateDirectory: pluginStateDir,
    resolveModel: (agentType) =>
      agentType === "plugin" ? defaultPluginModel : defaultGeneralSubagentModel,
    onChanged: (voiceSessionId) => {
      workGraph.markDirty(voiceSessionId);
      voice?.workerResultsChanged(voiceSessionId);
    },
    brainChoices: () => operators.brainChoices(),
    unavailable,
    ...(brain.speed && { brainSpeed: brain.speed }),
    timeZone: () => ownerClock.timeZone,
    allowResults: (voiceSessionId) => voice?.canHoldWorkerResults(voiceSessionId) === true,
    ownerLanguage: (voiceSessionId) => cardLanguage(ledger, voiceSessionId),
    isOwnerIn: (voiceSessionId) => voice?.isOwnerIn(voiceSessionId) === true,
    ownerCardNews: (voiceSessionId, generation) => voice?.ownerCardNews(voiceSessionId, generation),
    openCards: {
      of: (agentId) => voice?.openCardsOf(agentId) ?? [],
      withdraw: (agentId) => voice?.withdrawCardsOf(agentId) ?? [],
      outliveCall: (agentId) => voice?.hasCardToKeep(agentId) === true,
    },
    waitsWithCards: (...wait) => voice?.waitsWithCards(...wait) === true,
    cardWaitEnded: (...wait) => voice?.cardWaitEnded(...wait),
    takenOver: (...request) => voice?.requestTakenOver(...request),
    readUpload: async (voiceSessionId, id) => voice?.readUpload(voiceSessionId, id),
    readPhoneFile: phoneFiles.handOver,
    notesFolder:
      process.env.OVERSEER_AMBIENT_VAULT_ROOT ?? process.env.OVERSEER_OBSIDIAN_VAULT_ROOT,
  });
  const businessCalls = new BusinessCallModels(
    ledger.database,
    brainSubagents.profiles,
    unavailable,
  );
  const callReader: CallReader = {
    brain: brain.manager,
    model: (phoneSessionId) => businessCalls.model(phoneSessionId) ?? afterCallModel,
  };
  const hostname = listener.hostname!;
  const port = listener.port!;
  const phoneAddresses = daemonAddresses(process.env);
  let cachedEnrollmentOrigin: string | undefined;
  const resolveEnrollmentOrigin = async (quiet = false) => {
    if (cachedEnrollmentOrigin) return cachedEnrollmentOrigin;
    const origin =
      phoneAddresses.tailnet ??
      (await detectEnrollmentOrigin(
        hostname,
        port,
        quiet ? { quiet: true, timeoutMs: 3_000 } : {},
      ));
    cachedEnrollmentOrigin = origin;
    return origin;
  };
  let notifyPluginsChanged: (() => Promise<void>) | undefined;
  const connectorEvents = new ConnectorEventManager({
    store: ledger.connectorEvents,
    pool: pluginMcpPool,
    stateStore: ledger.plugins,
    eventsOrigin,
    allowLoopback: eventsAllowLoopback,
    protectSecret: (secret) => {
      protectText(secret);
      flightRecorder.protect(secret);
    },
    onChange: () => notifyPluginsChanged?.(),
    onError: (error) => console.error("Connector events error", errorMessage(error)),
  });
  const pluginManager = new PluginManager({
    stateStore: ledger.plugins,
    grants: pluginGrants,
    pool: pluginMcpPool,
    stateDirectory: pluginStateDir,
    secretPlane: onePassword,
    connectorEvents,
    onPluginInvalidated: (pluginName) => brainSubagents.closeForPlugin(pluginName),
    busyReason: (pluginName) =>
      voice?.hasActiveCall()
        ? "Waiting for the current call to end."
        : brainSubagents.isPluginBusy(pluginName)
          ? "Waiting for the current task to finish."
          : undefined,
    oauthInternetOrigin: phoneAddresses.internet,
    resolveOAuthCallbackOrigin: async () => {
      try {
        return await resolveEnrollmentOrigin(true);
      } catch {
        return undefined;
      }
    },
  });
  notifyPluginsChanged = () =>
    pluginManager
      .notifyChanged()
      .then(() => undefined)
      .catch(() => undefined);
  let quietPrepFallback: Omit<QuietPrepFallback, "invocation"> | undefined;
  if (quietPrep?.fallback) {
    const { model, fallback } = quietPrep;
    const providers = [model.instanceId, fallback.model.instanceId];
    quietPrepFallback = {
      brain: fallbackBrain ?? brain.manager,
      model: fallback.model,
      primaryProvider: model.instanceId,
      claims: new QuietPrepFailovers(ledger.database),
      // Read at each decision: a setting either API-key route would honour stops both.
      policyBlocked: () =>
        providers.some(
          (provider) =>
            (provider === ANTHROPIC_PROVIDER && anthropicAmbientSettings().length > 0) ||
            (provider === OLLAMA_CLOUD_PROVIDER && ollamaCloudAmbientSettings().length > 0),
        ),
    };
  }
  // Claims a previous process left open are closed, never resent.
  new QuietPrepFailovers(ledger.database).abandonUnsettled();
  if (quietPrep?.adaptive)
    console.log("quietPrep picks each child's tandem by sending its excerpt to the Decisions API");
  if (subagents?.foreground)
    console.log(
      "Foreground effort selection sends eligible typed Brain instructions to the metered OpenAI Decisions API",
    );
  // Scheduled learning reviews run on the brain, but only when learning is enabled and a routine
  // was created with the learning executor; none is created here.
  const routineOwner = currentOwner();
  const routineExecutors = daemonLearningExecutors(daemonLearning, {
    brain: brain.manager,
    model: { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
    database: ledger.database,
    transcripts: ledger.routineTranscripts,
    owner: routineOwner,
  });
  const operators: OperatorDrivers = new OperatorDrivers(
    t3Operators,
    { ...brain, chat: chatFromEnvironment(process.env, chatLane) },
    (voiceSessionId, threadGeneration) =>
      ledger.operatorGenerationDriver(voiceSessionId, threadGeneration),
    (id, generation) => {
      for (const lane of LANES) {
        const current = ledger.operatorBinding(id, lane);
        if (current?.threadGeneration === generation) return current.providerId;
      }
      // It has begun, but no request has been sent to it yet. One from a call runs the Brain's model.
      if (ledger.operatorGeneration(id, "chat")?.threadGeneration === generation) {
        const first = ledger
          .queuedTaskDispatches()
          .find(({ sessionId, lane }) => sessionId === id && lane === "chat");
        if (!first || !ledger.delegationForTask(id, first.taskId))
          return operators.chatModel()?.instanceId;
      }
      return businessCalls.model(id)?.instanceId;
    },
    savedOperatorOptions,
  );
  void operators.probe().catch(() => undefined);
  // Only Google Maps knows opening hours, so without a key for it no visit is looked into.
  const visits =
    !phoneToolsFixture && process.env.OVERSEER_GOOGLE_PLACES_API_KEY
      ? configuredPlaceSearch()
      : undefined;
  // The gateway and the runtime need each other; the runtime is bound once it exists.
  let voice:
    | Pick<
        Awaited<ReturnType<typeof createOperatorRuntime>>,
        | "readUpload"
        | "videoUpload"
        | "handleOpenAiFunctionCall"
        | "handleLastWordsDropped"
        | "handleOpenAiMemoryRecall"
        | "handleOpenAiVisit"
        | "handleOpenAiContextDropped"
        | "handleOpenAiContextCompacted"
        | "handleOpenAiSidebandReconnected"
        | "handleOwnerBack"
        | "handleVisualQuestion"
        | "desktopMode"
        | "engageDesktop"
        | "releaseDesktop"
        | "desktopWaiting"
        | "desktopSpeech"
        | "sceneSpeechStarted"
        | "phoneSceneCommand"
        | "desktopJudging"
        | "handleDesktopRequest"
        | "hasDesktopSnapshotCapability"
        | "activeTaskInstruction"
        | "activeWork"
        | "openWork"
        | "doneWork"
        | "finishedWork"
        | "keptForCall"
        | "callZone"
        | "waitingTask"
        | "offerPassed"
        | "recordVoiceTurn"
        | "recordVoiceStandby"
        | "recordVoiceAnalysisMode"
        | "handleAnalysisSwapCancelled"
        | "handleAnalysisQuestion"
        | "getAnalysisExitTakeaway"
        | "notifyAnalysisReadoutReady"
        | "handleSilentVisualDelegation"
        | "activeOpenAiProviderSessionId"
        | "hasActiveCall"
        | "openCall"
        | "singleActiveOpenAiSessionId"
        | "broadcastCallCostUpdated"
        | "foregroundTasks"
        | "pendingApprovalNodes"
        | "sessionTrustTier"
        | "sessionAuthState"
        | "phoneTrustGate"
        | "outboundErrands"
        | "canHoldWorkerResults"
        | "isOwnerIn"
        | "ownerCardNews"
        | "openCardsOf"
        | "withdrawCardsOf"
        | "hasCardToKeep"
        | "waitsWithCards"
        | "cardWaitEnded"
        | "requestTakenOver"
        | "workerResultsChanged"
        | "codingJobEnded"
      >
    | undefined;
  const recordingsDirectory = process.env.OVERSEER_RECORD_CALLS_DIR;
  const selftestForkFrom = process.env.OVERSEER_SELFTEST_FORK_FROM;
  const zdr = process.env.OVERSEER_OPENAI_ZDR === "1";
  if (
    selftestForkFrom !== undefined &&
    (memoryProfile === "production" ||
      !recordingsDirectory ||
      zdr ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(selftestForkFrom) ||
      phoneToolsFixture)
  )
    throw new StartupError("A fork checkpoint requires an isolated recorded owner selftest.");
  const onAuxiliaryUsage: UsageObserver = (usage, owner) => {
    try {
      const logicalCallId = ledger.usage.recordAuxiliaryUsage(usage, owner);
      if (owner && logicalCallId)
        voice?.broadcastCallCostUpdated(owner.voiceSessionId, logicalCallId);
    } catch (error) {
      console.error("Usage event could not be recorded", errorMessage(error));
    }
  };
  const checks: OpenAiChecks = new OpenAiChecks({
    log: (line) => console.error(line),
    database: ledger.database,
    ask: () =>
      createOpenAiCheck({
        apiKey: openAiApiKey,
        fetch: checks.wrap(),
        onUsage: onAuxiliaryUsage,
      })(),
  });
  const decisions = {
    onUsage: onAuxiliaryUsage,
    apiKey: openAiApiKey,
    fetch: checks.wrap(notedJudgeFetch()),
    onError: checks.report((error) =>
      console.error("Decisions request failed", errorMessage(error)),
    ),
  };
  // The loopback Brain also plays the background judge, including for a compiled helper.
  const judgeBackground = createBackgroundJudge(
    brainBaseUrl
      ? {
          apiKey: "loopback",
          fetch: notedJudgeFetch(
            Object.assign(
              (_url: string | URL | Request, init?: RequestInit) =>
                fetch(new URL("/v1/decisions", brainBaseUrl), init),
              fetch,
            ),
          ),
          onError: decisions.onError,
        }
      : decisions,
  );
  const toolIntentJudge = createToolIntentJudge(decisions);
  const liveDecisions = { ...decisions, fetch: checks.wrap() };
  const classifier = createDecisionsClassifier(liveDecisions);
  // Outside the diagnostics, as it is given the passphrase.
  void phoneLinePassphrase.keepSpellings(createPassphraseSpeller(liveDecisions), {
    signal: shutdown.signal,
    onError: checks.report((error) =>
      console.error("Spellings of the phone line passphrase", errorMessage(error)),
    ),
  });
  // On unless OVERSEER_MESSAGE_CHECK=0. Without it, a clearly stated message shows a card as soon as
  // the request has read anything by somebody else, and goes unchecked before that.
  const judgeAskedMessage =
    process.env.OVERSEER_MESSAGE_CHECK === "0" ? undefined : toolIntentJudge;
  // Enabled by default unless OVERSEER_CAMERA=0 disables it; live camera can also be toggled from
  // app settings (/v1/settings/camera). Local RAM frame ring is $0-idle; Fireworks examiner runs
  // strictly on demand for post-compaction lookback & fine-OCR when a key is configured.
  const cameraEnabledByEnv = process.env.OVERSEER_CAMERA !== "0";
  const cameraKeyFile = cameraEnabledByEnv ? validatedFireworksKeyFile : undefined;
  const lookRayPlaces = cameraEnabledByEnv
    ? new LookRayPlacesResolver({
        search: configuredPlaceSearch(),
        onError: (message) => console.log(message),
      })
    : undefined;
  const sessionLocale = (sessionId: string): VoiceLocale => {
    try {
      return personaLanguage(ledger.personaSnapshot(sessionId));
    } catch {
      return DEFAULT_VOICE_LOCALE;
    }
  };
  // Always instantiate the $0-idle CameraSessions tracker so screen-only outbound video metering,
  // `videoTransmitting`, and Analysis swap continuity work even when `OVERSEER_CAMERA=0` disables
  // camera frame ingestion and the Fireworks examiner.
  const camera = new CameraSessions({
    onExaminerUsage: onAuxiliaryUsage,
    ...(cameraKeyFile
      ? {
          examiner: createCameraExaminer(
            fireworksKeyReader(
              cameraKeyFile,
              process.env.OVERSEER_BRAIN_CREDENTIALS
                ? [process.env.OVERSEER_BRAIN_CREDENTIALS]
                : [],
            ),
            fireworksServiceTierFromEnvironment(process.env),
          ),
        }
      : {}),
    note: (sessionId, text) => openAiRealtime.noteCamera(sessionId, text),
    personaLanguage: sessionLocale,
    spatialTrace,
    ...(lookRayPlaces ? { lookRayPlaces } : {}),
    providerSessionId: (sessionId) => voice?.activeOpenAiProviderSessionId(sessionId),
    onVideoSeconds({ sessionId, providerSessionId, videoActiveSeconds }) {
      try {
        ledger.usage.recordVoiceVideoSeconds({
          voiceSessionId: sessionId,
          providerSessionId,
          model: OPENAI_LIVE_MODEL,
          videoActiveSeconds,
        });
        voice?.broadcastCallCostUpdated(
          sessionId,
          ledger.usage.logicalCallForLeg(sessionId, providerSessionId),
        );
      } catch (error) {
        console.error("Voice video usage could not be recorded", errorMessage(error));
      }
    },
    onVideoSenderStopped({ sessionId, previousSource }) {
      if (previousSource === "screen" && !camera.isOn(sessionId)) {
        openAiRealtime.noteVideoTransmitting(sessionId, { active: false, source: "none" });
      }
    },
    log: (message) => console.log(message),
  });
  const phoneRecordings: PhoneRecordings = new PhoneRecordings(
    ledger.database,
    join(dirname(ledgerPath), "phone-recordings"),
    (id, signal) => openAiRealtime.downloadRecording(id, signal),
    (error) => console.error("Phone recording failed", errorMessage(error)),
    recordingsDirectory && process.env.OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING === "1"
      ? async (part, wav) => {
          await mkdir(recordingsDirectory, { recursive: true, mode: 0o700 });
          await writeFile(join(recordingsDirectory, `${part.session}-${part.started}.wav`), wav, {
            mode: 0o600,
          });
        }
      : undefined,
  );
  const openAiRealtime = new OpenAiLiveGateway({
    classify: withoutCredentialsListed(classifier),
    judgeScreen: createScreenJudge(liveDecisions),
    judgeOpenTurn: createOpenTurnJudge(liveDecisions),
    apiKey: openAiApiKey,
    fetch: checks.wrap(fetch, { isSession: true }),
    audioControlFlags: resolveLiveAudioControlFlags(process.env),
    async onFunctionCall(call) {
      if (!voice) throw new Error("Operator runtime is not ready");
      await voice.handleOpenAiFunctionCall(call);
    },
    judgeLastWords: createLastWordsJudge(decisions),
    judgePhoneMenu: createPhoneMenuJudge(decisions),
    onKeysNotTaken: ({ voiceSessionId, tries }) =>
      voice?.outboundErrands?.keysNotTaken(voiceSessionId, tries),
    matchAnswer: createAnswerMatcher(decisions),
    judgePromise: withoutCredentialsIn(createPromiseJudge(decisions)),
    onRequestDropped: (request) => voice?.handleLastWordsDropped(request),
    onSidebandReconnected: (call) => voice?.handleOpenAiSidebandReconnected(call),
    judgeQuiet: createQuietJudge(decisions),
    onOwnerBack: (call) => voice?.handleOwnerBack(call),
    desktopMode: (sessionId, providerSessionId) => voice?.desktopMode(sessionId, providerSessionId),
    engageDesktop: (call) => voice?.engageDesktop(call) ?? false,
    releaseDesktop: (call) => voice?.releaseDesktop(call),
    onSceneSpeechStarted: (edge) => voice?.sceneSpeechStarted(edge),
    onPhoneSceneCommand: (turn) => voice?.phoneSceneCommand(turn),
    onDesktopSpeech: (edge) => voice?.desktopSpeech(edge),
    onDesktopJudging: (turn) => voice?.desktopJudging(turn),
    onDesktopRoute: (operation) => desktopTelemetry({ kind: "route", operation }),
    onDesktopRequest: (question) => voice?.handleDesktopRequest(question),
    desktopWaiting: (sessionId) => voice?.desktopWaiting(sessionId),
    onDesktopStatus: desktopStatusEvidence,
    async onVisualQuestion(question) {
      if (!voice) return;
      await voice.handleVisualQuestion(question);
    },
    snapshotConnectionEpoch: (voiceSessionId) =>
      ledger.currentSessionConnection(voiceSessionId)?.connectionEpoch,
    canInspectScreen: (voiceSessionId) =>
      voice?.sessionTrustTier(voiceSessionId) === "owner" &&
      (voice?.hasDesktopSnapshotCapability(voiceSessionId) ?? false),
    isPhoneAuthLocked: (voiceSessionId) =>
      voice?.sessionAuthState(voiceSessionId) === "owner_locked",
    isPhoneAuthLockedOut: (voiceSessionId) =>
      voice?.phoneTrustGate(voiceSessionId)?.snapshot().lockedOut === true,
    isExternalPhoneSession: (voiceSessionId) =>
      voice?.sessionTrustTier(voiceSessionId) === "external_phone",
    cameraOn: (voiceSessionId) => camera?.isOn(voiceSessionId) ?? false,
    videoTransmitting: (voiceSessionId) => camera?.isVideoTransmitting(voiceSessionId) ?? false,
    onSilentVisualDelegation: (delegation) => voice?.handleSilentVisualDelegation(delegation),
    activeTask: (voiceSessionId) => voice?.activeTaskInstruction(voiceSessionId),
    activeWork: (voiceSessionId, callId) => voice?.activeWork(voiceSessionId, callId),
    openWork: (voiceSessionId) => voice?.openWork(voiceSessionId),
    doneWork: (voiceSessionId, leg) => voice?.doneWork(voiceSessionId, leg) ?? [],
    finishedWork: (voiceSessionId, leg) => voice?.finishedWork(voiceSessionId, leg) ?? [],
    kept: (sessionId) => voice?.keptForCall(sessionId) ?? [],
    waitingTask: (voiceSessionId) => voice?.waitingTask(voiceSessionId),
    offerPassed: (voiceSessionId, offerId) => voice?.offerPassed(voiceSessionId, offerId),
    judgeHangup: createHangupJudge(decisions),
    judgeHeard: createHeardJudge({
      ...decisions,
      today: (atMs, call) => ownerClock.today(atMs, call && voice?.callZone(call.voiceSessionId)),
    }),
    judgeCheck: createCheckJudge(decisions),
    // On unless OVERSEER_REGISTER_ROUTING=0: matches her tone to what the other person is doing.
    ...(process.env.OVERSEER_REGISTER_ROUTING === "0"
      ? {}
      : { judgeRegister: createRegisterJudge(decisions) }),
    // On unless OVERSEER_BACKGROUND_CHECKS=0: quietly looks into what she mentions.
    ...(process.env.OVERSEER_BACKGROUND_CHECKS === "0"
      ? {}
      : {
          judgeBackground,
          onMemoryRecall: (input) => voice?.handleOpenAiMemoryRecall(input),
          ...(visits && { onVisit: (input) => voice?.handleOpenAiVisit(input) }),
        }),
    // On unless OVERSEER_CODE_EAR=0: listens to codes she says aloud, so she can put a slip right.
    ...(process.env.OVERSEER_CODE_EAR === "0"
      ? {}
      : {
          codeEar: createCodeEar({
            fetch: checks.wrap(),
            apiKey: openAiApiKey,
            isCode: createCodeJudge(decisions),
            onUsage: onAuxiliaryUsage,
          }),
        }),
    onRegister: ({ userTurn, register, confidence, latencyMs, switched }) =>
      console.log(
        `Register after user turn ${userTurn}: ${register} (${confidence.toFixed(2)}, ${latencyMs} ms)${switched ? ", switched" : ""}`,
      ),
    // Experimental: how she hears that work is still running (commentary, thinking or off).
    ...(process.env.OVERSEER_WORKING_NUDGES === "thinking" ||
    process.env.OVERSEER_WORKING_NUDGES === "off"
      ? { workingNudges: process.env.OVERSEER_WORKING_NUDGES }
      : {}),
    onProviderClosed: () => console.log("Live session closed by provider"),
    onUsage({
      voiceSessionId: session,
      providerSessionId,
      seconds,
      activeSeconds,
      pausedSeconds,
      reportedCostUsd,
      contextRatio,
    }) {
      note("call.usage", { session, seconds, activeSeconds, pausedSeconds, contextRatio });
      console.log(
        `Live usage: ${seconds ?? "?"} billable s (active ${activeSeconds ?? "?"}, standby ${pausedSeconds ?? "?"}), context ${contextRatio === undefined ? "unknown" : `${(contextRatio * 100).toFixed(1)}%`}`,
      );
      if (
        typeof seconds === "number" ||
        typeof activeSeconds === "number" ||
        typeof reportedCostUsd === "number" ||
        typeof pausedSeconds === "number"
      ) {
        try {
          ledger.usage.upsertVoiceUsage({
            voiceSessionId: session,
            providerSessionId,
            model: OPENAI_LIVE_MODEL,
            seconds,
            activeSeconds,
            pausedSeconds,
            reportedCostUsd,
          });
          voice?.broadcastCallCostUpdated(
            session,
            ledger.usage.logicalCallForLeg(session, providerSessionId),
          );
        } catch (error) {
          console.error("Voice usage could not be recorded", errorMessage(error));
        }
      }
    },
    onContextDropped: (call) => voice?.handleOpenAiContextDropped(call),
    onContextCompacted({ voiceSessionId: session, providerSessionId, before, after }) {
      voice?.handleOpenAiContextCompacted({ voiceSessionId: session, providerSessionId });
      note("call.compacted", { session, before, after });
      console.log(
        `Live context compacted: ${(before * 100).toFixed(1)}% -> ${(after * 100).toFixed(1)}%; work and recent results restated`,
      );
    },
    onStandby(change) {
      camera?.setStandby(change.voiceSessionId, change.standby);
      try {
        voice?.recordVoiceStandby(change);
      } catch (error) {
        console.error("Voice standby could not be recorded", errorMessage(error));
      }
    },
    onAnalysisModeChanged(change) {
      try {
        voice?.recordVoiceAnalysisMode(change);
      } catch (error) {
        console.error("Analysis mode state could not be recorded", errorMessage(error));
      }
    },
    onAnalysisSwapCancelled(cancel) {
      try {
        voice?.handleAnalysisSwapCancelled(cancel);
      } catch (error) {
        console.error("Analysis swap cancellation could not be handled", errorMessage(error));
      }
    },
    onAnalysisQuestion(question) {
      if (!voice) return Promise.resolve("Operator runtime is not ready.");
      return voice.handleAnalysisQuestion(question);
    },
    getAnalysisExitTakeaway(voiceSessionId) {
      return voice?.getAnalysisExitTakeaway(voiceSessionId);
    },
    onAnalysisReadoutReady(ready) {
      try {
        voice?.notifyAnalysisReadoutReady(ready);
      } catch (error) {
        console.error("Analysis readout ready notification failed", errorMessage(error));
      }
    },
    onTurn(turn) {
      try {
        voice?.recordVoiceTurn(turn);
      } catch (error) {
        console.error("Voice turn could not be recorded", errorMessage(error));
      }
    },
    // Opt-in, for tests and demos: OpenAI stores a recorded call for 30 days.
    recordCalls: Boolean(recordingsDirectory) && !zdr,
    allowAnalysisRecording: process.env.OVERSEER_VOICE_SELFTEST_ALLOW_ANALYSIS_RECORDING === "1",
    allowPhoneCallRecording: !zdr,
    onPhoneRecordingStarted: (session, provider, started) =>
      phoneRecordings.start(session, provider, started),
    onPhoneRecordingClosed: (id) =>
      void phoneRecordings.finish(id).catch((error) => console.error(errorMessage(error))),
    onRecording({ voiceSessionId, startedAt, wav }) {
      const path = join(recordingsDirectory!, `${voiceSessionId}-${startedAt}.wav`);
      void mkdir(recordingsDirectory!, { recursive: true, mode: 0o700 })
        .then(() => writeFile(path, wav, { mode: 0o600 }))
        .then(() => console.log(`Call recording saved to ${path}`))
        .catch((error: unknown) =>
          console.error("Call recording could not be saved", errorMessage(error)),
        );
    },
    onError: checks.report((error) => {
      note("error", { source: "live", error });
      console.error("OpenAI Live call operation failed", errorMessage(error));
    }),
    onDiagnostic(event) {
      if (event.type === "session.started") checks.recovered();
      noteLive(event);
    },
  });
  void phoneRecordings.resume(zdr).catch((error) => console.error(errorMessage(error)));
  const { token, publish: publishControlToken } = await resolveControlToken({
    environmentToken: process.env.OVERSEER_CONTROL_TOKEN,
    port,
  });
  const issueEnrollmentQr = async (displayName = generatedEnrollmentLabel()) => {
    const issued = ledger.createAndroidEnrollmentTicket(
      enrollmentTicketRequest(
        phoneAddresses.internet ?? (await resolveEnrollmentOrigin()),
        displayName,
      ),
    );
    return { qr: androidEnrollmentQrSchema.parse(JSON.parse(issued.payload)) };
  };
  const readVideo = createVideoReader({
    apiKey: openAiApiKey,
    fetch: checks.wrap(),
    onUsage: onAuxiliaryUsage,
  });
  const visionLane = createVisionLane({
    onUsage: onAuxiliaryUsage,
    apiKey: openAiApiKey,
    model: process.env.OVERSEER_VISION_MODEL,
    fetch: checks.wrap(),
    onError: checks.report((error) => {
      note("error", { source: "vision", error });
      console.error("Vision lane request failed", errorMessage(error));
    }),
  });
  if (localDesktop)
    void sweepSkyCuaObservations().catch(() => {
      console.error("Could not clean up expired window observations");
    });
  /** One for each thread of a call. It goes with what that thread knows of addresses. */
  const publicWebOfCalls = new WeakMap<WebAddresses, OperatorToolBinding>();
  let phoneCallLearning: PhoneCallLearningStore | undefined;
  if (daemonLearning.enabled) {
    try {
      phoneCallLearning = new PhoneCallLearningStore({ library: daemonLearning.library });
    } catch {
      console.error("Phone-call learning unavailable; continuing without lessons");
    }
  }
  // Computer use checks its images on each request, which only the Brain does.
  const computerUse = () => operators.brainChoices().length > 0;
  const whatsappAudio = new WhatsAppAudioReader({
    ledger,
    call: (tool, args, signal) =>
      pluginMcpPool.callReadOnlyTool(whatsappServer, tool, args, { signal, includeFile: true }),
    enabled: () => ledger.plugins.getInstallation(whatsappServer.plugin)?.enabled === true,
    onError: (error) => console.error("WhatsApp audio read failed:", errorMessage(error)),
  });
  const ownerWeb = (
    sessionId?: string,
    maxLookupsPerCall?: number,
    /** Of a call with somebody else, whose setting is stricter. */
    withOthers?: WebAddresses,
  ) => {
    if (memoryProfile !== "production" && phoneToolsFixture?.publicWeb)
      return createFixturePublicWebVerifyBinding(
        phoneToolsFixture,
        ledger.phoneLineSettings().ownerPhoneNumbers,
        true,
        undefined,
        maxLookupsPerCall,
      );
    const providerSessionId = sessionId && voice?.activeOpenAiProviderSessionId(sessionId);
    return createPublicWebVerifyBinding({
      ownerResearch: true,
      ...(withOthers && {
        isWithOthers: true,
        addresses: withOthers,
        ownerPhoneNumbers: ledger.phoneLineSettings().ownerPhoneNumbers,
      }),
      maxLookupsPerCall,
      voiceRequest: !!sessionId,
      openAiApiKey,
      onUsage: onAuxiliaryUsage,
      usageOwner:
        sessionId && providerSessionId
          ? { voiceSessionId: sessionId, providerSessionId }
          : undefined,
      braveSearchApiKey: process.env.BRAVE_SEARCH_API_KEY,
    });
  };
  const unattended: import("./objective-runner.ts").ObjectiveBrain = {
    brain: brain.manager,
    model: () => operators.chatModel() ?? defaultGeneralSubagentModel,
    web: (limit) => ownerWeb(undefined, limit),
    nodeRepl: helperRepl,
    ...(!phoneToolsFixture && {
      search: configuredPlaceSearch(),
    }),
  };
  const explorerModel = {
    instanceId: BRAIN_PROVIDER,
    model: DEFAULT_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "none" }],
  };
  const runtime = await createOperatorRuntime({
    onStopDelayed,
    ownerClock,
    phoneCallLearning,
    generateVoicePreview: (voiceId, language, style) =>
      generateOpenAiVoicePreview({
        apiKey: openAiApiKey,
        voice: voiceId,
        language,
        style,
        signal: shutdown.signal,
      }),
    transcribeDictation: createDictationTranscriber({
      apiKey: openAiApiKey,
      fetch: checks.wrap(),
      onUsage: onAuxiliaryUsage,
    }),
    translateMessage: ({ signal, ...input }) =>
      translateWithOpenAi(
        { apiKey: openAiApiKey, fetch: checks.wrap(), onUsage: onAuxiliaryUsage },
        { ...input, signal: AbortSignal.any([signal, shutdown.signal]) },
      ),
    generateReadAloud: ({ signal, ...input }) =>
      readAloudWithOpenAi({
        ...input,
        apiKey: openAiApiKey,
        signal: AbortSignal.any([signal, shutdown.signal]),
        onCompared: (counts) => note("read_aloud.compared", counts),
        onSession: ({ id, seconds }) =>
          onAuxiliaryUsage({
            provider: "openai",
            model: OPENAI_LIVE_MODEL,
            createdAt: new Date().toISOString(),
            requestId: id,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reportedCostUsd: priceVoiceUsage({ activeSeconds: seconds, pausedSeconds: 0 }).costUsd,
          }),
      }),
    // A packaged Mac never falls back to the separate snapshot model, even when
    // this configuration or an existing generation cannot use the foreground route.
    desktop: localDesktop
      ? {
          installed: () => skyCuaClient().isInstalled && computerUse(),
          open: () =>
            createSkyDesktop(process.env, undefined, {
              browser: browser?.(),
              logins: desktopLogins(),
            }),
          hasLogins: () => !!desktopLogins(),
          files: (run) => openFinderFiles(process.env, run),
          written: process.platform === "darwin" ? () => watchWrittenFiles() : undefined,
          preview: createDesktopPreview(),
          brain: brain.manager,
        }
      : undefined,
    resolveWindowCapture: () =>
      localDesktop && computerUse() ? desktopWindowObservation(process.env) : undefined,
    operators,
    t3Inspector: t3Operators.readOnlyInspector(),
    openAiRealtime,
    visionLane,
    camera,
    cameraCapable: cameraEnabledByEnv,
    pictureSettings: new PictureSettingsStore(dirname(ledgerPath), openAiApiKey),
    pairedOwnerFiles: {
      directory: dirname(ledgerPath),
      modelPaths: [
        process.env.OVERSEER_IDENTITY_FACE_EMBEDDER_PATH ??
          process.env.OVERSEER_AFFECT_FACE_EMBEDDER_PATH,
        // Beside the app that starts this service, where it looks first itself.
        process.env.OVERSEER_APP_MODELS &&
          join(process.env.OVERSEER_APP_MODELS, "face_recognition_sface_2021dec.onnx"),
        join(homedir(), ".overseer", "models", "face_recognition_sface_2021dec.onnx"),
      ].filter((path): path is string => Boolean(path)),
    },
    analysisMode: {
      brain: brain.manager,
      classify: classifier,
      model: brain.foreground
        ? {
            instanceId: brain.foreground.provider,
            model: brain.foreground.model,
            options: [{ id: "reasoningEffort", value: "high" }],
          }
        : { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
      flightRecorder,
      spatialTrace,
    },
    btwMode: {
      brain: brain.manager,
      model: brain.foreground
        ? {
            instanceId: brain.foreground.provider,
            model: brain.foreground.model,
            options: [{ id: "reasoningEffort", value: "high" }],
          }
        : { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
    },
    judgeReply: createReplyJudge(decisions),
    judgeNarration: createNarrationJudge(decisions),
    judgeJob: createJobJudge(decisions),
    judgeEntry: createEntryJudges(decisions),
    pickAnswers: createAnswerPicker(decisions),
    matchAnswer: createAnswerMatcher(decisions),
    triageWatchEvent: createWatchTriage(decisions),
    judgeWhatsAppReply: createWhatsAppReplyJudge(decisions),
    judgeErrand: createErrandJudge(decisions),
    judgeCallEnd: createCallEndJudge(decisions),
    readBooking: createBookingReader(callReader),
    readEarlierEntry: createEarlierEntryReader(callReader),
    readAppointmentChange: createAppointmentChangeReader(callReader),
    readCallBack: createCallBackReader(callReader),
    readAppointment: createAppointmentReader(callReader),
    summarizeCall: createCallSummarizer(callReader),
    readIncomingCall: createIncomingCallReader(callReader),
    writeCallWork: createCallWorkWriter(callReader),
    phoneTimeZone: phoneCalendarStartup?.timeZone,
    judgeCallback: createErrandJudge(decisions),
    hindsight,
    brainRule,
    listLearnedProcedures,
    liveContextEnabled: process.env.OVERSEER_LIVE_CONTEXT_BRIEFING !== "0",
    liveForksEnabled:
      process.env.OVERSEER_LIVE_FORKS === "1" && Boolean(recordingsDirectory) && !zdr,
    ...(selftestForkFrom && { selftestForkFrom }),
    ...(liveContextFixture ? { liveContextFixture } : {}),
    episodeRefiner: {
      brain: brain.manager,
      model: afterCallModel,
    },
    obsidianRead: () => obsidian,
    dashboardRead: () => dashboard,
    phoneReadings,
    phoneAppointments,
    phoneContacts: new PhoneContacts(ledger.database),
    phoneTexts: new PhoneTexts(
      ledger.database,
      process.env.OVERSEER_FCM_PROJECT_ID
        ? fcmPhoneTexts(process.env.OVERSEER_FCM_PROJECT_ID)
        : undefined,
    ),
    phoneFiles,
    ownerConnections: (current, sessionId) => [
      watchVideo({
        pool: pluginMcpPool,
        ledger: ledger.database.filename,
        phone: phoneFiles.saveForWatch,
        upload: async (id) => voice?.videoUpload(sessionId, id),
        read: readVideo,
        current,
      }),
      connectedReads(brainSubagents, pluginMcpPool, current),
      ownerFiles(
        current,
        ledger,
        process.env.OVERSEER_AMBIENT_VAULT_ROOT ?? process.env.OVERSEER_OBSIDIAN_VAULT_ROOT,
      ),
    ],
    fastmailRead,
    googleCalendarRead,
    googleContactsRead,
    googleDriveRead,
    gmailLabelRead,
    codingWorkers,
    brainSubagents,
    businessCalls,
    nodeRepl: nodeRepls,
    deferredTools,
    workGraph,
    plugins: pluginManager,
    apparition: pluginMcpPool,
    whatsappEnabled: () => ledger.plugins.getInstallation(whatsappServer.plugin)?.enabled,
    whatsappCall: pluginMcpPool.callTool.bind(pluginMcpPool),
    whatsappRead: async (tool, args, signal) => {
      const result = await pluginMcpPool.callReadOnlyTool(whatsappServer, tool, args, { signal });
      if (result.isError) throw new Error("WhatsApp read failed");
      return result.data;
    },
    phoneRecordings,
    recordingUnavailable: zdr,
    readWhatsAppAudio: (itemId) => whatsappAudio.read(itemId),
    whatsappFiles: whatsappAudio,
    connectorEvents,
    onePassword,
    phoneLinePassphrase,
    phoneLineControl,
    openAiChecks: checks,
    courierReceiptMail: phoneToolsFixture ? undefined : fastmailRead,
    phoneDataScrubber,
    preCallResearch: () => ({
      obsidianStore: businesses,
      sources: createDaemonPreCallSources({
        ...(!phoneToolsFixture
          ? {
              hindsight,
              fastmailRead,
              googlePlacesApiKey: process.env.OVERSEER_GOOGLE_PLACES_API_KEY,
              placeSearch: configuredPlaceSearch(),
            }
          : {}),
        ...(phoneToolsFixture
          ? (() => {
              const fixtureSources = createFixtureLookupSources(phoneToolsFixture);
              return {
                ...(fixtureSources.email ? { emailToolBinding: fixtureSources.email } : {}),
                ...(fixtureSources.whatsapp
                  ? { whatsappToolBinding: fixtureSources.whatsapp }
                  : {}),
                ...(fixtureSources.hindsight
                  ? { hindsightToolBinding: fixtureSources.hindsight }
                  : {}),
              };
            })()
          : {}),
        getOwnerPhoneNumbers: () => ledger.phoneLineSettings().ownerPhoneNumbers,
        publicWebBinding: () => {
          const ownerPhoneNumbers = ledger.phoneLineSettings().ownerPhoneNumbers;
          return phoneToolsFixture
            ? createFixturePublicWebVerifyBinding(phoneToolsFixture, ownerPhoneNumbers)
            : createPublicWebVerifyBinding({
                braveSearchApiKey: process.env.BRAVE_SEARCH_API_KEY,
                ownerPhoneNumbers,
              });
        },
      }),
    }),
    personalReference: (sessionId) =>
      personalReference
        ? {
            briefingRevision: () => personalReference!.briefingRevision(),
            bind: (isCurrent) => {
              const bound = personalReference?.bind(isCurrent);
              return bound && process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG
                ? observePhoneToolBinding(bound, sessionId ?? "phone-call", phoneToolsTelemetry)
                : bound;
            },
          }
        : undefined,
    nowFollowup: (sessionId) =>
      !sessionId
        ? nowFollowup
        : !errandVault.privateOnly && nowFollowup
          ? {
              bind: (isCurrent) => {
                const bound = nowFollowup?.bind(isCurrent);
                return bound && process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG
                  ? observePhoneToolBinding(bound, sessionId ?? "phone-call", phoneToolsTelemetry)
                  : bound;
              },
            }
          : undefined,
    phoneCalendar: (sessionId, phoneLine, isCurrent) => {
      const bound = phoneToolsFixture
        ? createFixturePhoneCalendarBinding(phoneToolsFixture, phoneLine, phoneDataScrubber).bind(
            isCurrent,
          )
        : phoneCalendarStartup
          ? phoneCalendarStartup.bind(phoneLine, isCurrent, phoneDataScrubber)
          : phoneAppointments.bindCall(isCurrent, { asyncScrubber: phoneDataScrubber });
      if (!bound) return undefined;
      return process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG
        ? observePhoneToolBinding(bound, sessionId, phoneToolsTelemetry)
        : bound;
    },
    // Only the self-test's fixture answers through this. A real call reads the sources themselves.
    personalLookup: (sessionId) => {
      if (!phoneToolsFixture) return;
      const sources = createFixtureLookupSources(phoneToolsFixture);
      if (!Object.keys(sources).length) return;
      const brainRunner = createBrainPersonalLookupRunner({
        brain: brain.manager,
        model: defaultGeneralSubagentModel,
      });
      const subagent = createPersonalLookupSubagent({
        sources,
        runner: createFixtureLookupRunner(phoneToolsFixture, brainRunner),
        asyncScrubber: phoneDataScrubber,
      });
      return {
        bind: (isCurrent) => {
          const bound = subagent.bind(isCurrent);
          return process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG
            ? observePhoneToolBinding(bound, sessionId, phoneToolsTelemetry)
            : bound;
        },
      };
    },
    ownerWeb,
    placeSearch: unattended.search,
    // Security invariant (PR #264): NEVER pass PhoneLinePassphraseStore into public-web-verify!
    // Kept with the addresses of the call, so that a page can be read on in a later turn.
    publicWebVerify: (sessionId, addresses) => {
      const known = publicWebOfCalls.get(addresses);
      if (known) return known;
      const raw = phoneToolsFixture
        ? createFixturePublicWebVerifyBinding(
            phoneToolsFixture,
            ledger.phoneLineSettings().ownerPhoneNumbers,
            false,
            addresses,
          )
        : ownerWeb(undefined, undefined, addresses);
      const binding = process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG
        ? observePhoneToolBinding(raw, sessionId, phoneToolsTelemetry)
        : raw;
      publicWebOfCalls.set(addresses, binding);
      return binding;
    },
    phoneCallControl:
      phoneToolsFixture || process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG
        ? {
            endCall({ sessionId, reason }) {
              phoneToolsTelemetry.record({
                kind: "end_phone_call",
                sessionId,
                toolName: "end_phone_call",
                args: { reason },
                outcome: "completed",
              });
              openAiRealtime.closeCall(sessionId);
            },
            sendDtmf({ sessionId, digits, pauseMs }) {
              if (phoneToolsFixture?.failKeypad) {
                phoneToolsTelemetry.record({
                  kind: "tool_call",
                  sessionId,
                  toolName: "send_dtmf",
                  outcome: "failed",
                });
                throw new Error("Synthetic keypad command failed");
              }
              phoneToolsTelemetry.record({
                kind: "dtmf_sent",
                sessionId,
                toolName: "send_dtmf",
                args: { digits, pauseMs },
                outcome: "completed",
              });
              // Never log raw IVR digits (PINs/account numbers/voicemail codes) to diagnostics.
              note("phone_call.dtmf", { sessionId, digitCount: digits.length, pauseMs });
            },
          }
        : {
            ...phoneLineAdapter,
            async endCall(input) {
              await phoneLineAdapter.endCall(input);
              openAiRealtime.closeCall(input.sessionId);
            },
            async sendDtmf(input) {
              const sent = await phoneLineAdapter.sendDtmf(input);
              // Never log raw IVR digits (PINs/account numbers/voicemail codes) to diagnostics.
              note("phone_call.dtmf", {
                sessionId: input.sessionId,
                digitCount: input.digits.length,
                pauseMs: input.pauseMs,
                ...(sent?.sentAs ? { sentAs: sent.sentAs } : {}),
              });
              return sent;
            },
          },
    onOwnerEscalation: async (escalation) => {
      note("phone_call.escalation", {
        escalationId: escalation.escalationId,
        sessionId: escalation.sessionId,
        urgency: escalation.urgency,
      });
      if (phoneToolsFixture || process.env.OVERSEER_SELFTEST_PHONE_TOOLS_LOG) {
        phoneToolsTelemetry.record({
          kind: "owner_escalation",
          sessionId: escalation.sessionId,
          toolName: "escalate_to_owner",
          data: escalation,
          outcome: "recorded",
        });
        return {
          delivered: true,
          status: "delivered",
          channel: "selftest_fixture",
          isPending: true,
        };
      }
      if (!voice?.outboundErrands) {
        return {
          delivered: false,
          status: "recorded",
          channel: "none",
          note: "Owner escalation coordinator is not ready yet; do not tell the caller that Bex has been notified.",
        };
      }
      return voice.outboundErrands.handleOwnerEscalation(escalation);
    },
    onPhoneAuthEvent: (event) => {
      phoneToolsTelemetry.record({
        kind: "phone_auth",
        sessionId: event.sessionId,
        data: event,
        outcome: event.type,
      });
    },
    onOnePasswordSettingsChanged: async () => {
      await brainSubagents.closeAllPluginSubagents();
      await pluginMcpPool.evictAll();
      await pluginManager.notifyChanged().catch(() => undefined);
    },
    // The runtime has withheld the conversation. A secret is read only if that is on record.
    excludeSessionFromHindsight: (sessionId, threadGeneration) =>
      isWithheldFromMemory(ledger, { sessionId, threadGeneration }),
    isSessionExcludedFromHindsight: (sessionId, threadGeneration) =>
      isWithheldFromMemory(ledger, { sessionId, threadGeneration }),
    judgePurchase: createPurchaseJudge(decisions),
    judgeRuleChange: createRuleChangeJudge(decisions),
    judgeAskedMessage,
    portableRead: portableMcp?.configuredPortableMcpRead(
      portableSelection,
      ledger.database,
      ledgerPath,
    ),
    ledger,
    listener,
    hostname,
    port,
    routineExecutors,
    ...(daemonLearning.procedureDiscovery && {
      procedureDiscovery: daemonLearning.procedureDiscovery,
    }),
    ...(daemonLearning.nativeLearning && {
      nativeLearning: daemonLearning.nativeLearning,
    }),
    ...(subagents?.learning && {
      routineTandems: new Map([[LEARNING_EXECUTOR, subagents.learning]]),
    }),
    routineOwner,
    ...(process.env.OVERSEER_OBJECTIVES === "1" && {
      objectiveBrain: { ...unattended, browse: localBrowse(process.env, openBrowser), savedLogins },
    }),
    callNotesBrain: unattended,
    handoffPush: process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmHandoffPush(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
    phoneLineWakePush: process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmPhoneLineWakePush(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
    phoneInboxPush: process.env.OVERSEER_FCM_PROJECT_ID
      ? fcmPhoneInboxPush(process.env.OVERSEER_FCM_PROJECT_ID)
      : undefined,
    authenticate: (request): boolean | AuthPrincipal => {
      const admin = controlAdmin(request, token, localDesktop);
      if (admin) return admin;
      const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const device = ledger.authenticateAndroidDevice(supplied);
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
    addresses: phoneAddresses,
    createAndroidEnrollmentTicket: (request) => ledger.createAndroidEnrollmentTicket(request),
    createAndroidEnrollmentQr: issueEnrollmentQr,
    exchangeAndroidEnrollment: (request, environmentId) =>
      ledger.enrollAndroidDevice(request, Date.now(), environmentId),
    listAndroidDevices: () => ledger.androidDevices(),
    revokeAndroidDevice(deviceId) {
      queueMicrotask(deleteUnusedVariables);
      return ledger.revokeAndroidDevice(deviceId);
    },
    backgroundChecksEnabled: process.env.OVERSEER_BACKGROUND_CHECKS !== "0",
    explorers: {
      ...unattended,
      available: async () => !(await unavailable(explorerModel)),
      judge: judgeBackground,
      model: () => explorerModel,
    },
    backgroundReads: brainBackgroundReads(
      brain.manager,
      defaultGeneralSubagentModel,
      pluginMcpPool,
      {
        unread:
          process.env.OVERSEER_WHATSAPP_UNREAD !== "0" &&
          !process.env.OVERSEER_SELFTEST_LIVE_CONTEXT_FIXTURE,
        weather: process.env.OVERSEER_WEATHER_SUMMARY === "1",
        ...(visits && { visits }),
      },
    ),
    taskEffort: subagents?.foreground && {
      selection: subagents.foreground,
      probe: (signal) => brain.manager.probe(signal),
      pick: createTandemPicker(decisions, "foreground"),
    },
    ...(quietPrep
      ? {
          quietPrep: {
            brain: primaryBrain ?? brain.manager,
            model: quietPrep.model,
            // Once per child, after its credential check; any unusable answer keeps the static tandem.
            ...(quietPrep.adaptive && {
              adaptive: {
                selection: quietPrep.adaptive,
                pick: createTandemPicker(decisions),
              },
            }),
            ...(quietPrepFallback && { fallback: quietPrepFallback }),
          },
        }
      : {
          quietPrep: {
            brain: brain.manager,
            model: defaultGeneralSubagentModel,
          },
        }),
    onError: (error) =>
      console.error("overseerd background operation failed:", errorMessage(error)),
  });
  voice = runtime;
  allowPointerIndex = runtime.canPeekContext;
  isThreadAtRest = runtime.isThreadAtRest;
  const connectorEventDispatcher = new ConnectorEventDispatcher({
    store: ledger.connectorEvents,
    pool: pluginMcpPool,
    watchRules: runtime.watchRules,
    whatsappActivity: runtime.whatsappActivity,
    isWhatsAppBetweenUs: runtime.isWhatsAppBetweenUs,
    wakes: runtime.eventWakes,
    brain: brain.manager,
    resolveModel: () => defaultPluginModel,
    onError: (error) => console.error("Connector event dispatch error", errorMessage(error)),
  });
  connectorEvents.setEventHandler((receipt, subscription) =>
    connectorEventDispatcher.dispatchReceipt(receipt, subscription),
  );
  connectorEvents.start();
  const stopWhatsApp = startWhatsAppSubscriptions(ledger, connectorEvents, pluginManager);
  whatsappAudio.start();
  const pluginAutoUpdater = new PluginAutoUpdater({
    manager: pluginManager,
    stateStore: ledger.plugins,
    onError: (error) => console.error("Plugin update check failed:", errorMessage(error)),
  });
  pluginAutoUpdater.start();

  if (enrollmentQr) {
    const origin = enrollmentQr.origin
      ? canonicalEnrollmentOrigin(enrollmentQr.origin)
      : (phoneAddresses.internet ?? (await resolveEnrollmentOrigin()));
    const issued = ledger.createAndroidEnrollmentTicket(
      enrollmentTicketRequest(origin, enrollmentQr.displayName),
    );
    await renderEnrollmentQr(issued.payload);
  }

  await publishControlToken();
  if (localDesktop)
    await publishDesktopInstance(localDesktop, token).catch((error) =>
      console.error("This computer is not offered to an app here", errorMessage(error)),
    );
  let closing = false;
  const vaultRoot = process.env.OVERSEER_OBSIDIAN_VAULT_ROOT;
  await Promise.all([
    configureObsidianBusinessStore(
      errandVault.root,
      () => console.error("Assistant business notes are unavailable"),
      { asyncScrubber: phoneDataScrubber },
    ).then((store) => {
      if (closing) store?.[Symbol.dispose]();
      else businesses = store;
    }),
    configureObsidianRead(process.env.OVERSEER_AMBIENT_VAULT_ROOT, () =>
      console.error("Owner dashboard is unavailable"),
    ).then((read) => {
      if (closing) read?.[Symbol.dispose]();
      else dashboard = read;
    }),
    configureObsidianRead(vaultRoot, () => console.error("Obsidian note reading is unavailable"), {
      pathsJson: process.env.OVERSEER_OBSIDIAN_DISCOVERY_PATHS,
      onInvalid: () => console.error("Obsidian note discovery has invalid configuration"),
    })
      .then((read) => {
        if (closing) read?.[Symbol.dispose]();
        else obsidian = read;
      })
      .catch(() => undefined),
    configurePersonalReferenceRead(
      personalReferenceVault(process.env),
      () => console.error("Personal Reference note reading is unavailable"),
      { asyncScrubber: phoneDataScrubber },
    )
      .then((read) => {
        if (closing) read?.[Symbol.dispose]();
        else personalReference = read;
      })
      .catch(() => undefined),
    configureNowFollowupWrite(
      errandVault.root,
      () => console.error("Now.md follow-up writing is unavailable"),
      {
        asyncScrubber: phoneDataScrubber,
        get timeZone() {
          return clockIn(ownerClock.timeZone).zone;
        },
      },
    )
      .then((writer) => {
        if (closing) writer?.[Symbol.dispose]();
        else nowFollowup = writer;
      })
      .catch(() => undefined),
  ]);
  const stopHindsight = hindsight?.captureEnabled
    ? startLedgerCapture(
        ledger,
        hindsight,
        () => console.error("Hindsight capture failed"),
        (sessionId) => voice?.openCall(sessionId),
        () => runtime.hasActiveCall() || runtime.isAnsweringChat(),
      )
    : () => hindsight?.close();
  console.log(`overseerd listening on ${runtime.server.hostname}:${runtime.port}`);
  if (cameraEnabledByEnv)
    console.log(
      ledger.cameraSettings().cameraEnabled
        ? "Live camera support is enabled ($0-idle local frame ring; on-demand lookback only)"
        : "Live camera support is available and currently toggled off in settings",
    );
  return async () => {
    closing = true;
    shutdown.abort();
    stopWhatsApp();
    whatsappAudio.close();
    businesses?.[Symbol.dispose]();
    obsidian?.[Symbol.dispose]();
    dashboard?.[Symbol.dispose]();
    personalReference?.[Symbol.dispose]();
    nowFollowup?.[Symbol.dispose]();
    codingWorkers?.[Symbol.dispose]();
    await phoneToolsTelemetry.flush().catch(() => undefined);
    try {
      await stopHindsight();
    } finally {
      try {
        // An update that is unsubscribing needs the event manager to finish.
        await pluginAutoUpdater.close();
        await Promise.all([connectorEventDispatcher.close(), connectorEvents.close()]);
      } finally {
        try {
          await runtime.close();
        } finally {
          try {
            phoneCallLearning?.close();
            pluginManager.close();
            phoneLineControl.close();
            onePassword.close();
            await pluginMcpPool.close();
            await Promise.all(
              [...LANES.map((lane) => nodeRepls[lane]), helperRepl].map((pool) => pool.close()),
            );
            workGraph.close();
            // The quiet lane only starts discarding its child; wait for it to settle.
            await closeQuietPrepRoutes();
          } finally {
            flightRecorder.close();
            spatialTrace.clearAll();
            lookRayPlaces?.clearAll();
            phoneRecordings.close();
            ledger.close();
            await diagnostics?.close();
          }
        }
      }
    }
  };
}
