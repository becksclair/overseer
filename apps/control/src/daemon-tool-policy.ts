import { z } from "zod";
import {
  currentModelToolName,
  operatorAvailabilitySchema,
  requestedModelSchema,
  type OperatorAvailability,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { PERSONA_VOICE_PATTERNS, resolvePersonaVoice } from "@overseer/personas";
import { type TrustTier, type VoiceProvider } from "@overseer/protocol";
import {
  DaemonToolApprovals,
  daemonToolScopeKey,
  type DaemonApprovalCommand,
  type DaemonToolOwner,
  type DaemonToolScope,
  type WatchRemovalApproval,
} from "./daemon-tool-approvals.ts";
import type { Ledger } from "./ledger.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker, type WatchRule } from "./watch-rules.ts";

const listWatchRules = {
  name: "list_watch_rules",
  description: "List the daemon's configured watch rules.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
} as const;
const listReminders = {
  name: "list_reminders",
  description:
    "List a bounded view of scheduled, paused, and unread reminders for the current owner.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
} as const;
const getCurrentModel = {
  name: currentModelToolName,
  description:
    "Read the model ID and reasoning effort Overseer requested for this turn. Unspecified means the request omitted effort. The provider's internal choices are unknown.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
  validateRawArguments: true,
} as const;
const listRoutines = {
  name: "list_routines",
  description:
    "List up to five anonymous action schedules, newest first. Shows paused or active with the next due time. Never infer identity or successful execution from schedule state.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
  validateRawArguments: true,
} as const;
const getSessionVoice = {
  name: "get_session_voice",
  description:
    "Read the voice provider and voice this conversation is set to. It is the conversation's saved setting, even when no call is active. It does not say whether a call is live or which model is running.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
  validateRawArguments: true,
} as const;
export const getCallWeather = {
  name: "get_call_weather",
  description:
    "Read this call's current weather measurement, if available. Does not request a location or refresh the weather.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
  validateRawArguments: true,
} as const;
const getDaemonHealth = {
  name: "get_daemon_health",
  description:
    "Read daemon health and last known aggregate operator status. Available means at least one operator is available, even if T3 is offline.",
  risk: "read-only",
  inputSchema: z.strictObject({}),
} as const;
const removeWatchRule = {
  name: "remove_watch_rule",
  description: "Ask for approval to remove a watch rule by ID.",
  risk: "local-state",
  requiresApproval: true,
  inputSchema: z.strictObject({ ruleId: z.uuid() }),
  validateRawArguments: true,
} as const;

export const daemonPolicyToolNames: readonly string[] = [
  listWatchRules.name,
  removeWatchRule.name,
  listReminders.name,
  listRoutines.name,
  getCurrentModel.name,
  getSessionVoice.name,
  getCallWeather.name,
  getDaemonHealth.name,
];

export type DaemonToolTrigger = "user" | "read-only";
export type DaemonToolResult =
  | { kind: "result"; rules: WatchRule[] }
  | { kind: "result"; ok: true; operator?: Pick<OperatorAvailability, "status"> }
  | {
      kind: "untrusted";
      source: "reminders";
      data: ReturnType<Ledger["reminders"]["foregroundList"]>;
    }
  | { kind: "approval-required"; approval: WatchRemovalApproval }
  | { kind: "denied"; reason: string };

export class DaemonToolPolicy {
  private readonly watchRules: WatchRulesBroker;
  private readonly approvals: DaemonToolApprovals;
  private readonly availabilitySnapshot?: () => OperatorAvailability | undefined;

  constructor(
    private readonly ledger: Ledger,
    options: {
      watchRules?: WatchRulesBroker;
      now?: () => number;
      availabilitySnapshot?: () => OperatorAvailability | undefined;
    } = {},
  ) {
    this.watchRules =
      options.watchRules ?? new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) });
    if (!this.watchRules.usesDatabase(ledger.database))
      throw new Error("Watch rules must share the ledger connection with daemon tool approvals");
    this.approvals = new DaemonToolApprovals(ledger, this.watchRules, options.now);
    this.availabilitySnapshot = options.availabilitySnapshot;
  }

  private isLiveOwner(scope: DaemonToolScope): boolean {
    // actionSession checks the current Android enrollment as well as release and handoff.
    return this.ledger.actionSession(scope.sessionId)?.epoch === scope.connectionEpoch;
  }

  /** Only the service's desktop Brain registry offers this read. No fallback to saved settings. */
  bindCurrentModelRead(): OperatorToolBinding {
    return {
      tools: [getCurrentModel],
      invoke: async (name, args, call) => {
        if (name !== getCurrentModel.name || !getCurrentModel.inputSchema.safeParse(args).success)
          return { kind: "denied", reason: "Invalid model lookup arguments" };
        const request = requestedModelSchema.safeParse(call.requestedModel);
        if (!request.success) return { kind: "denied", reason: "Current request unavailable" };
        return { kind: "untrusted", source: "current-model", data: request.data };
      },
    };
  }

  /**
   * Only the service's desktop Brain registry offers this read, for its own bound session. It
   * reads the provider and voice frozen with the session, never the current defaults.
   */
  bindSessionVoiceRead(sessionId: string): OperatorToolBinding {
    return {
      tools: [getSessionVoice],
      invoke: async (name, args) => {
        if (name !== getSessionVoice.name || !getSessionVoice.inputSchema.safeParse(args).success)
          return { kind: "denied", reason: "Invalid session voice arguments" };
        const voice = this.sessionVoice(sessionId);
        if (!voice) return { kind: "denied", reason: "Session voice unavailable" };
        return { kind: "untrusted", source: "session-voice", data: voice };
      },
    };
  }

  private sessionVoice(sessionId: string): { provider: VoiceProvider; voice: string } | undefined {
    const provider = this.ledger.actionSession(sessionId)?.provider;
    if (!provider) return;
    let voice: unknown;
    try {
      const persona = this.ledger.personaSnapshot(sessionId);
      const requested =
        provider === "openai"
          ? (() => {
              try {
                return this.ledger.sessionSettings(sessionId).desired.realtime.voice;
              } catch {
                return undefined;
              }
            })()
          : undefined;
      voice = resolvePersonaVoice(persona, provider, requested, { fallbackToDefault: true });
    } catch {
      return;
    }
    return typeof voice === "string" && PERSONA_VOICE_PATTERNS[provider].test(voice)
      ? { provider, voice }
      : undefined;
  }

  /** Only the service's desktop Brain registry can establish this narrower authority. */
  bindRoutineRead(): OperatorToolBinding {
    return {
      tools: [listRoutines],
      invoke: async (name, args) => {
        if (name !== listRoutines.name || !listRoutines.inputSchema.safeParse(args).success)
          return { kind: "denied", reason: "Invalid routine lookup arguments" };
        return {
          kind: "untrusted",
          source: "routines",
          data: this.ledger.reminders.foregroundRoutines(),
        };
      },
    };
  }

  /** The owner's own voice call reads their reminders. A typed request has this through `bind`. */
  bindReminderRead(): OperatorToolBinding {
    return {
      tools: [listReminders],
      invoke: async (name, args) => {
        if (name !== listReminders.name || !listReminders.inputSchema.safeParse(args).success)
          return { kind: "denied", reason: "Invalid reminder lookup arguments" };
        return {
          kind: "untrusted",
          source: "reminders",
          data: this.ledger.reminders.foregroundList(),
        };
      },
    };
  }

  bind(
    trigger: DaemonToolTrigger,
    currentScope: () => DaemonToolScope | undefined,
    expectedScope = currentScope(),
    trustTier: TrustTier = "owner",
  ) {
    if (!expectedScope) throw new Error("An active task and authenticated owner are required");
    if (trustTier !== "owner") {
      return {
        tools: [],
        invoke: (name: string): DaemonToolResult => ({
          kind: "denied",
          reason: `Daemon tool "${name}" is blocked in external_phone sessions`,
        }),
      };
    }
    const key = daemonToolScopeKey(expectedScope);
    const offerOwnerReads = trigger === "user" && this.isLiveOwner(expectedScope);
    const tools = [
      listWatchRules,
      ...(trigger === "user" ? [removeWatchRule] : []),
      ...(offerOwnerReads ? [listReminders, getDaemonHealth] : []),
    ];
    return {
      tools,
      invoke: (name: string, args: unknown): DaemonToolResult => {
        const current = currentScope();
        if (!current || daemonToolScopeKey(current) !== key)
          return { kind: "denied", reason: "Tool binding is no longer active" };
        if (name === listWatchRules.name) {
          if (!listWatchRules.inputSchema.safeParse(args).success)
            return { kind: "denied", reason: "Invalid watch rule lookup arguments" };
          return { kind: "result", rules: this.watchRules.listRules() };
        }
        if (name === listReminders.name || name === getDaemonHealth.name) {
          if (!offerOwnerReads || !this.isLiveOwner(current))
            return { kind: "denied", reason: "Tool is unavailable for this trigger or owner" };
          if (name === getDaemonHealth.name) {
            if (!getDaemonHealth.inputSchema.safeParse(args).success)
              return { kind: "denied", reason: "Invalid daemon health arguments" };
            const operator = operatorAvailabilitySchema.safeParse(this.availabilitySnapshot?.());
            return {
              kind: "result",
              ok: true,
              ...(operator.success && { operator: { status: operator.data.status } }),
            };
          }
          if (!listReminders.inputSchema.safeParse(args).success)
            return { kind: "denied", reason: "Invalid reminder lookup arguments" };
          return {
            kind: "untrusted",
            source: "reminders",
            data: this.ledger.reminders.foregroundList(),
          };
        }
        if (name !== removeWatchRule.name || trigger !== "user")
          return { kind: "denied", reason: "Tool is unavailable for this trigger" };
        const parsed = removeWatchRule.inputSchema.safeParse(args);
        if (!parsed.success)
          return { kind: "denied", reason: "Invalid watch rule removal arguments" };
        const approval = this.approvals.propose(current, parsed.data.ruleId);
        if (approval === "missing") return { kind: "denied", reason: "Watch rule was not found" };
        if (approval === "uncertain")
          return { kind: "denied", reason: "The previous tool effect needs reconciliation" };
        return { kind: "approval-required", approval };
      },
    };
  }

  respond(command: DaemonApprovalCommand, currentScope: () => DaemonToolScope | undefined) {
    return this.approvals.respond(command, currentScope);
  }

  currentCard(owner: DaemonToolOwner, scope: DaemonToolScope | undefined) {
    return this.approvals.currentCard(owner, scope);
  }

  awaitDecision(approvalId: string, wait: { signal?: AbortSignal; isCurrent: () => boolean }) {
    return this.approvals.awaitDecision(approvalId, wait);
  }

  lookup(command: DaemonApprovalCommand, owner: DaemonToolOwner) {
    return this.approvals.lookup(command, owner);
  }
}
