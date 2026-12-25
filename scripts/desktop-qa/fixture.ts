import {
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_GLM_MODEL,
} from "../../packages/operator-contract/src/index";
import {
  ANTHROPIC_PROVIDER,
  BRAIN_PROVIDER,
  FIREWORKS_PROVIDER,
} from "../../packages/brain-operator/src/index";
import { SessionPlanStore } from "../../apps/control/src/session-plan-store";
import type { CommandEnvelope } from "../../packages/protocol/src/index";
import { type EventDraft, Ledger } from "../../apps/control/src/ledger";
import { brainChoice } from "../../apps/control/src/operator-drivers";
import { createControlService } from "../../apps/control/src/service";
import type { DaemonToolScope } from "../../apps/control/src/daemon-tool-approvals";
import { createCodingWorkerLane } from "../../apps/control/src/worker-lane";
import type { BrainSubagentCoordinator } from "../../apps/control/src/brain-subagents";
import { WorkerProfileSettingsStore } from "../../apps/control/src/worker-profiles";
import { WhatsAppAudioReader } from "../../apps/control/src/whatsapp-audio";
import clip from "./clip.mp4" with { type: "file" };
import toneFile from "./tone.mp3" with { type: "file" };
import voiceNote from "./voice-note.ogg" with { type: "file" };

const [database, marker] = process.argv.slice(2);
const token = process.env.OVERSEER_CONTROL_TOKEN;
if (!database || !marker || !token) throw new Error("Missing QA ledger, marker or fixture token");
const ledger = new Ledger(database);
const apparition = process.argv.includes("--apparition");
const sceneId = crypto.randomUUID();
let revision = 1;
let selected: string | undefined;
const outcome = (data: unknown, isError = false) => ({
  trust: "untrusted" as const,
  data,
  text: "",
  isError,
  durationMs: 1,
});
const permissions = process.argv.includes("--permissions");

/** One message asks to send media and keeps her busy, and what follows waits its turn. */
const media = process.argv.includes("--media");
let busy = false;
let authorizeSend: Parameters<BrainSubagentCoordinator["bind"]>[0]["authorizePluginCall"];
const event = (command: CommandEnvelope, type: string, payload: object) =>
  ({
    eventId: `${type}:${command.commandId}`,
    source: "operator",
    ingestionPolicy: "eligible",
    taskId: command.taskId ?? command.commandId,
    type,
    payload,
  }) as EventDraft;

let active: DaemonToolScope | undefined;
const effects: string[] = [];
const codingWorkers = permissions
  ? createCodingWorkerLane({
      ledger,
      host: {
        binding: async () => ({
          canSend: true,
          namespace: "fixture",
          projectId: "synthetic-editor",
          instanceId: "claudeAgent",
          model: "claude-haiku-5-5",
        }),
        launch: async () => "synthetic-thread",
        send: async (_, text, __, commit) => {
          commit?.();
          effects.push(text);
        },
        read: async () => ({ status: "idle", running: false }),
        interrupt: async () => {
          effects.push("stopped");
        },
      },
    })
  : undefined;
if (codingWorkers) await codingWorkers.start();
if (process.argv.includes("--shell")) {
  for (let i = 0; i < 24; i++) ledger.startSessionConnection(`history-${i}`, "openai", "desktop");
}
if (process.argv.includes("--attachments")) {
  const id = "qa-quarantined";
  ledger.operatorDriver = "t3";
  const epoch = ledger.startSessionConnection(id, "openai", "desktop");
  for (let i = 1; i <= 41; i++)
    ledger.appendEvent(id, epoch, {
      eventId: crypto.randomUUID(),
      source: "operator",
      ingestionPolicy: "exclude",
      type: "AssistantTurnFinal",
      payload: { turnId: crypto.randomUUID(), text: `Saved message number ${i}.` },
    });
  ledger.database
    .query("INSERT INTO legacy_operator_quarantine (session_id, reason, settling) VALUES (?, ?, 1)")
    .run(id, "while the operator is settling");
  ledger.operatorDriver = "brain";
}
const epoch = ledger.startSessionConnection(marker, "openai", "desktop");
if (apparition) {
  new SessionPlanStore(ledger.database).replacePlan({
    voiceSessionId: marker,
    threadGeneration: ledger.operatorGeneration(marker)?.threadGeneration ?? 1,
    expectedRevision: 0,
    updatedBy: "user",
    items: Array.from({ length: 10 }, (_, i) => ({
      id: "check-" + i,
      text: "Prepare item " + (i + 1),
      status: "pending" as const,
    })),
  });
  ledger.appendEvent(marker, epoch, {
    eventId: crypto.randomUUID(),
    source: "operator",
    ingestionPolicy: "eligible",
    type: "AssistantTurnFinal",
    payload: {
      turnId: crypto.randomUUID(),
      text: `Here are your picks for tonight.\n\n[[apparition:${sceneId}]]`,
    },
  });
}
// Stands in for the WhatsApp connector: one voice note saved before audio support, transcribed late.
let polls = 0;
const whatsappAudio = new WhatsAppAudioReader({
  ledger,
  enabled: () => true,
  async call(tool, args) {
    if (tool === "read_messages")
      return outcome({
        messages: [
          {
            id: "voice123",
            chat_id: "chat123",
            time: new Date().toISOString(),
            from_me: false,
            kind: "audio",
            attachment: { id: "att_voice", duration_seconds: 8, voice_note: true },
          },
        ],
      });
    if (args.format === "original")
      return { ...outcome({}), file: await Bun.file(voiceNote).bytes() };
    if (args.job_id && ++polls > 1)
      return {
        ...outcome({ status: "complete" }),
        text: "Hi, it's Nora. The survey moved to Thursday, at the glass studio. Bring the blue folder, and call me when you're close.",
      };
    return outcome({ status: "pending", job_id: "job", retry_after_seconds: 2 });
  },
});
if (process.argv.includes("--whatsapp")) {
  const now = new Date().toISOString();
  ledger.phoneErrands.upsertInboxItem({
    kind: "whatsapp",
    whatsappMessage: { chatId: "chat123", messageId: "abc123" },
    itemId: "qa-reply",
    priority: "high",
    state: "unread",
    title: "WhatsApp · Nora",
    summary: "The survey moved to Thursday at the glass studio.",
    lockScreenSummary: "Message",
    actions: [],
    deepLink: "overseer://phone-inbox/qa-reply",
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    dedupeKey: "qa-reply",
  });
  const earlier = new Date(Date.now() - 60_000).toISOString();
  ledger.phoneErrands.upsertInboxItem({
    kind: "whatsapp",
    whatsappMessage: { chatId: "chat123", messageId: "voice123" },
    itemId: "qa-voice",
    priority: "normal",
    state: "unread",
    title: "WhatsApp · Nora",
    summary: "audio",
    lockScreenSummary: "Message",
    actions: [],
    deepLink: "overseer://phone-inbox/qa-voice",
    createdAt: earlier,
    updatedAt: earlier,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    dedupeKey: "qa-voice",
  });
  whatsappAudio.start();
}
if (apparition || process.argv.includes("--phone-inbox")) {
  const createdAt = new Date().toISOString();
  const errandId = "qa-repair-errand";
  ledger.phoneErrands.createErrand({
    errandId,
    originatingSessionId: marker,
    venueName: "Repair shop",
    normalizedPhone: "+34900111222",
    goal: "Check pickup",
    state: "awaiting_owner_input",
    createdAt,
  });
  const card = ledger.phoneErrands.createDecisionCard({
    errandId,
    sessionId: marker,
    title: "Repair shop",
    question: "Is pickup at 18:30 okay?",
    lockScreenPrompt: "Decision needed",
    urgency: "high",
    options: [
      { id: "yes", label: "Yes, proceed", kind: "yes" },
      { id: "no", label: "No, cancel", kind: "no" },
      { id: "other", label: "Other instructions", kind: "other" },
    ],
    allowFreeText: true,
  });
  ledger.phoneErrands.upsertInboxItem({
    itemId: "qa-repair",
    kind: "call_summary",
    priority: "normal",
    state: "unread",
    title: "Workshop update",
    summary: "The shop quoted 52 euros.",
    lockScreenSummary: "Update",
    errandId,
    decisionCardId: card.cardId,
    linkedNowFollowupId: errandId,
    linkedCalendarEventId: "fixture-calendar-event",
    actions: [
      { id: "correct", kind: "correct", label: "Correct live instructions" },
      { id: "callback", kind: "callback", label: "Call back for status" },
      { id: "cancel", kind: "cancel", label: "Cancel errand" },
    ],
    deepLink: "overseer://phone-inbox/qa-repair",
    createdAt,
    updatedAt: createdAt,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    dedupeKey: "qa-repair",
  });
}
const brains = [
  { provider: FIREWORKS_PROVIDER, model: FIREWORKS_BRAIN_MODEL },
  { provider: FIREWORKS_PROVIDER, model: FIREWORKS_GLM_MODEL },
  { provider: BRAIN_PROVIDER, model: "gpt-6.1-terra" },
  { provider: ANTHROPIC_PROVIDER, model: "claude-sonnet-5-6" },
].map(brainChoice);
const brain = brains[0]!;
ledger.prepareBrainEfforts();
const workerModels = [...brains];
const profiles = new WorkerProfileSettingsStore(
  ledger.database,
  { spentUsd: () => 1.84 },
  () => workerModels,
);
// The daemon loses its Claude key while the settings page is open.
process.on("SIGUSR2", () => void workerModels.pop());
const service = createControlService({
  generateVoicePreview: async () => {
    const tone = Int16Array.from({ length: 48_000 }, (_, i) => 800 * Math.sin(i / 10));
    return new Uint8Array(tone.buffer);
  },
  readWhatsAppAudio: (itemId) => whatsappAudio.read(itemId),
  answerPhoneDecision: async (reply) => ledger.phoneErrands.answerDecisionCard(reply),
  hostname: "127.0.0.1",
  port: 0,
  ledger,
  threadModel: async (id, change) => {
    const efforts = brain.effort!.values.map(String);
    if (change) {
      if (!change.effort || !efforts.includes(change.effort) || !change.expectedThreadGeneration)
        throw new Error("Invalid effort choice");
      ledger.setBrainEffort(id, change.expectedThreadGeneration, change.effort);
    }
    return {
      instanceId: brain.provider,
      model: brain.model,
      modelLabel: brain.model_label,
      threadGeneration: ledger.operatorGeneration(id)?.threadGeneration,
      efforts,
      effort: ledger.brainEffort(id) ?? "high",
    };
  },
  brainChoices: () => brains,
  brainSubagents: process.argv.includes("--workers")
    ? ({ profiles } as BrainSubagentCoordinator)
    : media
      ? ({
          bind(context) {
            authorizeSend = context.authorizePluginCall;
          },
        } as Partial<BrainSubagentCoordinator> as BrainSubagentCoordinator)
      : undefined,
  codingWorkers,
  apparition: apparition
    ? {
        async callReadOnlyTool(_, name, input) {
          const args = input as { id: string; revision?: number };
          if (name !== "scene_state" || args.id !== sceneId) throw new Error("Unexpected read");
          console.log(JSON.stringify({ read: args.revision ?? "full" }));
          if (args.revision === revision) return outcome({ unchanged: true });
          return outcome({
            id: sceneId,
            revision,
            presented: false,
            title: "Tonight",
            body: "Choose a film.",
            scene: {
              layout: "fan",
              position: "center",
              motion: "deal",
              selected,
              items: [
                {
                  id: "one",
                  title: "First light",
                  subtitle: "Drama",
                  image:
                    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQiFoAAAHQASMcErYsAAAAAElFTkSuQmCC",
                },
                {
                  id: "two",
                  title: "After hours",
                  subtitle: "Comedy",
                  detail: "A midnight adventure.",
                  actions: [{ id: "play", label: "Play" }],
                },
                { id: "three", title: "Orbits", subtitle: "Sci-fi" },
              ],
            },
          });
        },
        async callTool({ plugin, server }, name, input, options) {
          const args = input as Record<string, unknown>;
          if (name !== "interact" || args.id !== sceneId || args.revision !== revision)
            throw new Error("Unexpected interaction");
          const allowed = await options?.authorize?.({
            plugin,
            server,
            tool: { name, inputSchema: {}, annotations: { destructiveHint: false } },
            arguments: args,
            permissionTier: "ask",
            decision: "require_approval",
            signal: options.signal,
          });
          if (!allowed) throw new Error("Denied");
          revision++;
          if (revision === 2) {
            selected = "three";
            return outcome({}, true);
          }
          if (args.type !== "select" || args.itemId !== "two") throw new Error("Unexpected action");
          selected = "two";
          return outcome({});
        },
      }
    : undefined,
  activeToolDispatch: () => active,
  draftTransport: permissions
    ? {
        channel: "Local fixture",
        async send(delivery) {
          effects.push(delivery.body);
          return { status: "sent", messageRef: "local" };
        },
      }
    : undefined,
  holdTask: (command) =>
    media && busy && command.type === "TaskSteer"
      ? [
          event(command, "TaskAccepted", {
            title: command.payload.instruction.slice(0, 120),
            queued: true,
          }),
          event(command, "TaskProgress", { message: "Waiting for its turn" }),
        ]
      : undefined,
  async afterCommit(command, result, scope) {
    if (media && scope && command.type === "TaskSteer" && !busy) {
      busy = true;
      active = scope;
      service.bindOperatorTools(scope, "user", Promise.resolve(true), () => active === scope);
      const files = [await Bun.file(toneFile).bytes(), await Bun.file(clip).bytes()];
      const allowed = await authorizeSend!({
        plugin: "whatsapp-connector",
        server: "whatsapp",
        tool: { name: "confirm_draft", inputSchema: {}, annotations: { destructiveHint: true } },
        arguments: { decision: "send" },
        permissionTier: "ask",
        decision: "require_approval",
        message: {
          kind: "chat",
          service: "WhatsApp",
          recipient: { kind: "person", name: "Mara", number: "+1 202 555 0123" },
          text: "From the rehearsal",
          attachments: [
            { name: "Audio file (MP3)", size: files[0]!.length, preview: "audio" },
            { name: "Video (MP4)", size: files[1]!.length, preview: "video" },
          ],
          hiddenCharacters: false,
        },
        files: new Map(files.map((bytes, index) => [index, bytes])),
      });
      console.log(JSON.stringify({ allowed }));
      return;
    }
    if (!permissions || !scope || result.duplicate || command.type !== "TaskSteer") return;
    active = scope;
    const tools = service.bindOperatorTools(
      scope,
      "user",
      Promise.resolve(true),
      () => active === scope,
    )!;
    const invoke = (name: string, args: unknown) =>
      tools.invoke(name, args, { toolCallId: crypto.randomUUID(), untrustedSources: ["fastmail"] });
    const { jobId } = (await invoke("delegate_coding", {
      task: "Fix the date formatter.\nKeep the existing timezone.",
    })) as { jobId: string };
    await invoke("coding_steer", {
      jobId,
      message:
        "Review changes to the following files.\n" +
        "fixture.ts\n".repeat(90) +
        "End of follow-up.",
    });
    await invoke("coding_cancel", { jobId });
    await invoke("draft_message", {
      recipient: { name: "Élise Tan", address: "editor@example.invalid" },
      subject: "Release notes",
      body: "First line.\n  Indented line.",
    });
    console.log(JSON.stringify({ effects }));
    active = undefined;
  },
  // Accept typed tasks as the runtime would, so the ledger binds their attachments.
  decide: (command) =>
    media && command.type === "TaskCancel"
      ? [event(command, "TaskCancelled", { reason: "Cancelled" })]
      : command.type === "TaskSteer"
        ? [
            {
              eventId: `accepted:${command.commandId}`,
              source: "operator",
              ingestionPolicy: "eligible",
              taskId: command.taskId ?? command.commandId,
              type: "TaskAccepted",
              payload: { title: command.payload.instruction.slice(0, 120) },
            },
          ]
        : [],
  authenticate: (request) => request.headers.get("authorization") === `Bearer ${token}`,
});
console.log(JSON.stringify({ port: service.port }));
process.once("SIGTERM", async () => {
  codingWorkers?.[Symbol.dispose]();
  await service.close();
  ledger.close();
  process.exit(0);
});
