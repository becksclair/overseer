import { markCorrectionToolName } from "./learning/brain-learning-tools.ts";
import { PROCEDURE_TOOL_NAMES } from "./learning/discovery.ts";
import { callCalendarTool } from "./call-calendars.ts";
import { standingTools } from "./standing-instructions.ts";
import { PUBLIC_WEB_TOOL_NAMES } from "./public-web-verify.ts";
import {
  codeModeSearchCatalog,
  type CodeModeDiscoveryCatalog,
  type CodeModeDiscoveryNamespace,
  type CodeModeDiscoveryTool,
} from "@overseer/brain-operator/codemode";
import { toolParameters } from "@overseer/brain-operator";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { z } from "zod";
import { readOpenMattersToolName } from "./open-matters.ts";
import { findPhoneFilesTool, openPhoneFileTool, saveToPhone } from "./phone-files.ts";
import { removeAppointment, saveAppointment } from "./phone-appointments.ts";
import { decidePhoneErrandToolName } from "./outbound-errand.ts";
import { endPhoneCallToolName, sendDtmfToolName } from "./phone-call-tools.ts";
import { useComputerTool } from "./use-computer.ts";
import { endVoiceCallToolName } from "./voice-call-tools.ts";
import { reminderChangeTools } from "./reminder-changes.ts";
import { askOwnerTool } from "./ask-owner.ts";
import { requestTools } from "./request-tools.ts";
import { saveReminderTool } from "./voice-reminders.ts";
import { nodeReplToolNames } from "./node-repl-worker.ts";
import { runOnPhoneTool } from "./phone-commands.ts";
import { phonePhotoTools } from "./phone-photos.ts";
import { lookAtPhoneScreen } from "./phone-screen.ts";
import { showInConversation } from "./show-files.ts";

export const TOOL_SEARCH_TOOL_NAME = "tool_search";

/**
 * Where she finds what the owner has and plans. They are in sight because what to look for is hers
 * to see, and a search finds only what she already has in mind.
 */
export const OWNER_LOOKUPS: readonly string[] = [
  "list_connected_reads",
  "read_connected_app",
  "find_vault_notes",
  "obsidian_find_notes",
  "obsidian_read_note",
  "find_files",
  "read_file",
  findPhoneFilesTool.name,
  openPhoneFileTool.name,
  "read_phone_location",
  "calendar_list_upcoming",
  "fastmail_search_subjects",
  "read_phone_texts",
  "get_call_weather",
];

/** Everyday and subagent tools stay always-on so normal turns need zero extra search calls. */
export const DEFAULT_CORE_BRAIN_TOOLS: ReadonlySet<string> = new Set([
  ...OWNER_LOOKUPS,
  ...standingTools.map((tool) => tool.name),
  saveReminderTool.name,
  "objectives",
  readOpenMattersToolName,
  decidePhoneErrandToolName,
  "list_reminders",
  ...reminderChangeTools.map((tool) => tool.name),
  "memory_recall",
  "peek_context",
  "search_pointers",
  "list_plugins",
  "apparition_host",
  "nearby_places",
  // By its name alone she takes it to be only for what is near.
  "find_nearby_place",
  showInConversation.name,
  "create_picture",
  "edit_pictures",
  "picture_settings",
  // The phone holds a shared screen only for a short time.
  lookAtPhoneScreen.name,
  // Nothing else says that she can use the computer, or run anything on the phone.
  useComputerTool.name,
  runOnPhoneTool.name,
  // People stand and wait for these.
  ...phonePhotoTools.map((tool) => tool.name),
  ...requestTools.map((tool) => tool.name),
  askOwnerTool.name,
  ...PUBLIC_WEB_TOOL_NAMES,
  // Behind the search they were never looked for, so nothing was learned or used.
  ...PROCEDURE_TOOL_NAMES,
  "watch_video",
  "spawn_agent",
  "send_input",
  "wait_agent",
  "list_agents",
  "read_agent",
  "close_agent",
  ...nodeReplToolNames,
  // It has to be in sight wherever something could be bought.
  PURCHASE_CARD_TOOL,
  endPhoneCallToolName,
  sendDtmfToolName,
  endVoiceCallToolName,
  // Behind the search she took changing the calendar for something she cannot do.
  "read_phone_calendar",
  // A search for it by name gave her others.
  "read_errand_lists",
  saveAppointment.name,
  removeAppointment.name,
  saveToPhone.name,
  // It comes with a call, as the one above does.
  callCalendarTool.name,
]);

const CATEGORY_NAMESPACES: readonly CodeModeDiscoveryNamespace[] = [
  {
    name: "reminders",
    description: "Reminders and scheduled routines: create reminders and list routines.",
  },
  {
    name: "watch_rules",
    description:
      "Watch rules: list, add, or remove triggers that watch topics and notify when conditions match.",
  },
  {
    name: "email_calendar",
    description:
      "Email and calendar: draft messages, Fastmail search, Gmail labels, Google Calendar events, contacts, and Drive files.",
  },
  {
    name: "notes",
    description: "Notes and memory: Obsidian find and read notes, memory retain and forget.",
  },
  {
    name: "coding",
    description:
      "Coding workers and T3 coding threads: inspect git repositories, branches, codebases, and files, run shell commands, start coding jobs, inspect status, send follow-ups, cancel work, and watch T3 threads.",
  },
  {
    name: "daemon",
    description:
      "Daemon health, status, voice session, current model, plugin introspection, and diagnostics.",
  },
  { name: "weather", description: "Current weather for a place." },
  {
    name: "node_repl",
    description:
      "Persistent JavaScript session (javascript, node_repl): run code or scripts, calculate, work with data, files, PDF documents and images, reset the session and add node module directories.",
  },
  { name: "general", description: "Additional Overseer tools and utilities." },
];

type ToolDefinition = OperatorToolBinding["tools"][number];

const MAX_ALREADY_YOURS = 5;

const toolSearchArgsSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(10).optional(),
});

/** Bound for some requests of a conversation and not for others, by how each one arrived. */
const PER_REQUEST_TOOLS: ReadonlySet<string> = new Set([markCorrectionToolName]);

/**
 * Names the tools behind the search, so it never suggests one that this request did not get.
 * It is part of the cached prompt: the same tools always give the same words, whatever their order
 * and whichever of them are loaded. Those that come and go between requests are left out.
 */
const toolSearchTool = (deferred: readonly ToolDefinition[]) => ({
  name: TOOL_SEARCH_TOOL_NAME,
  description:
    "Find and load deferred Overseer tools by name or by what they do. Behind it for this " +
    `request: ${deferred
      .map(({ name }) => name)
      .filter((name) => !PER_REQUEST_TOOLS.has(name))
      .toSorted()
      .join(", ")}. Some requests have more, which a search finds. ` +
    "The matching tools are yours right after it, to be called directly. " +
    "`alreadyYours` names matching tools that you have without a search.",
  inputSchema: toolSearchArgsSchema,
  validateRawArguments: true as const,
});

type WrapOptions = {
  sessionId: string;
  threadGeneration: number;
  /** Tool names whose descriptions/schemas originate from untrusted remote sources (e.g. portable MCP). */
  untrustedToolNames?: ReadonlySet<string>;
  /** Admission and liveness gate enforced before executing `tool_search` and mutating loaded state. */
  authorize?: (call: Parameters<OperatorToolBinding["invoke"]>[2]) => Promise<boolean> | boolean;
  onToolsLoaded?: (toolNames: string[]) => void;
};

function categoryForTool(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("weather")) return "weather";
  if (n.includes("t3_thread")) return "coding";
  if (n.includes("watch") || n.includes("connector_event")) return "watch_rules";
  if ((nodeReplToolNames as readonly string[]).includes(name)) return "node_repl";
  if (n.includes("reminder") || n.includes("routine")) return "reminders";
  if (
    n.includes("draft") ||
    n.includes("mail") ||
    n.includes("gmail") ||
    n.includes("calendar") ||
    n.includes("contact") ||
    n.includes("drive") ||
    n.includes("email") ||
    n.includes("message")
  )
    return "email_calendar";
  if (
    n.includes("obsidian") ||
    n.includes("note") ||
    n.includes("memory") ||
    n.includes("procedure") ||
    n.includes("retain") ||
    n.includes("recall")
  )
    return "notes";
  if (
    n.includes("coding") ||
    n.includes("worker") ||
    n.includes("t3") ||
    n.includes("thread") ||
    n.includes("job")
  )
    return "coding";
  if (
    n.includes("health") ||
    n.includes("status") ||
    n.includes("daemon") ||
    n.includes("voice") ||
    n.includes("model") ||
    n.includes("plugin") ||
    n.includes("session") ||
    n.includes("analysis") ||
    n.includes("diagnostic")
  )
    return "daemon";
  if (n.includes("phone") || n === "send_dtmf") return "daemon";
  return "general";
}

function catalogOf(tools: CodeModeDiscoveryTool[]): CodeModeDiscoveryCatalog {
  const used = new Set(tools.map((tool) => tool.namespace));
  return { tools, namespaces: CATEGORY_NAMESPACES.filter(({ name }) => used.has(name)) };
}

export class DeferredToolRegistry {
  readonly loadedByGeneration = new Map<string, Set<string>>();
  private keyOf(sessionId: string, threadGeneration: number): string {
    return `${sessionId}/${threadGeneration}`;
  }

  loadedTools(sessionId: string, threadGeneration: number): string[] {
    return [...(this.loadedByGeneration.get(this.keyOf(sessionId, threadGeneration)) ?? [])];
  }

  clearGeneration(sessionId: string, threadGeneration: number): void {
    this.loadedByGeneration.delete(this.keyOf(sessionId, threadGeneration));
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}/`;
    for (const key of this.loadedByGeneration.keys()) {
      if (key.startsWith(prefix)) this.loadedByGeneration.delete(key);
    }
  }

  wrap(binding: OperatorToolBinding, options: WrapOptions): OperatorToolBinding {
    // Desktop and window grants carry their own tool policy; never alter their tool list.
    if (binding.desktop || binding.verifyObservation) return binding;

    const alwaysOn: ToolDefinition[] = [];
    const deferred: ToolDefinition[] = [];
    for (const tool of binding.tools) {
      if (DEFAULT_CORE_BRAIN_TOOLS.has(tool.name)) alwaysOn.push(tool);
      else deferred.push(tool);
    }
    if (deferred.length === 0) return binding;

    const deferredByName = new Map<string, ToolDefinition>();
    const discoveryTools: CodeModeDiscoveryTool[] = deferred.map((tool) => {
      deferredByName.set(tool.name, tool);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: toolParameters(tool.inputSchema),
        namespace: categoryForTool(tool.name),
      };
    });
    const catalog = catalogOf(discoveryTools);
    const ownCatalog = catalogOf(
      alwaysOn.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: {},
        namespace: categoryForTool(tool.name),
      })),
    );

    const key = this.keyOf(options.sessionId, options.threadGeneration);
    let loadedSet = this.loadedByGeneration.get(key);
    if (!loadedSet) {
      loadedSet = new Set<string>();
      this.loadedByGeneration.set(key, loadedSet);
    }
    const loaded = loadedSet;
    const alreadyLoaded = deferred.filter((tool) => loaded.has(tool.name));
    const activeTools: ToolDefinition[] = [...alwaysOn, toolSearchTool(deferred), ...alreadyLoaded];

    const loadedByGeneration = this.loadedByGeneration;
    return {
      ...(binding.getSkillOverride && { getSkillOverride: binding.getSkillOverride }),
      tools: activeTools,
      async invoke(name, args, call) {
        if (name === TOOL_SEARCH_TOOL_NAME) {
          if (call.signal?.aborted) {
            return { kind: "denied", reason: "Tool binding is no longer active." };
          }
          if (options.authorize) {
            const allowed = await options.authorize(call);
            if (!allowed || call.signal?.aborted) {
              return { kind: "denied", reason: "Tool binding is no longer active." };
            }
          }
          if (loadedByGeneration.get(key) !== loaded) {
            return { kind: "denied", reason: "Tool binding is no longer active." };
          }
          const parsed = toolSearchArgsSchema.safeParse(args);
          if (!parsed.success) return { kind: "denied", reason: "Invalid tool_search arguments." };
          const matched = codeModeSearchCatalog(catalog, parsed.data.query, parsed.data.limit ?? 5);
          const newlyLoaded: ToolDefinition[] = [];
          for (const match of matched) {
            if (loaded.has(match.name)) continue;
            loaded.add(match.name);
            const definition = deferredByName.get(match.name);
            if (definition) newlyLoaded.push(definition);
          }
          if (newlyLoaded.length > 0) {
            activeTools.push(...newlyLoaded);
            options.onToolsLoaded?.(newlyLoaded.map((tool) => tool.name));
          }
          // The next request has their definitions, so the result does not repeat them.
          const loadedEntries = matched.map(({ name: match }) => ({ name: match }));
          const totalDeferredRemaining = deferred.filter((tool) => !loaded.has(tool.name)).length;
          // A search for a tool that is in sight anyway must not read as if there were none.
          const alreadyYours = codeModeSearchCatalog(
            ownCatalog,
            parsed.data.query,
            MAX_ALREADY_YOURS,
          ).map((tool) => tool.name);
          const found = {
            loaded: loadedEntries,
            ...(alreadyYours.length && { alreadyYours }),
            totalDeferredRemaining,
          };
          if (
            options.untrustedToolNames &&
            matched.some((match) => options.untrustedToolNames!.has(match.name))
          ) {
            return {
              kind: "untrusted",
              source: "portable-mcp",
              sourceLabels: [],
              data: found,
            };
          }
          return { kind: "result", ...found };
        }
        if (DEFAULT_CORE_BRAIN_TOOLS.has(name) || (loaded.has(name) && deferredByName.has(name))) {
          return binding.invoke(name, args, call);
        }
        if (deferredByName.has(name)) {
          return {
            kind: "denied",
            reason: `Tool "${name}" is deferred; call tool_search first to load it.`,
          };
        }
        return binding.invoke(name, args, call);
      },
    };
  }
}
