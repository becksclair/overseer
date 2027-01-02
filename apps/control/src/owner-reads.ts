import { join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { CallCalendarRead } from "./call-calendars.ts";
import {
  bindConnectorEventTools,
  LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME,
} from "./connector-event-tools.ts";
import { currentWeather } from "./current-weather.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { DaemonToolPolicy, getCallWeather } from "./daemon-tool-policy.ts";
import { combineOperatorToolBindings } from "./external-phone-policy.ts";
import { spokenContactLookup } from "./google-contacts-read.ts";
import { recalledSources } from "./hindsight-recall.ts";
import type { Ledger } from "./ledger.ts";
import { errandNotes } from "./live-context-briefing.ts";
import { obsidianReadNoteToolName } from "./obsidian-read.ts";
import { phoneReadNames } from "./phone-readings.ts";
import { phoneContactsTool } from "./phone-contacts.ts";
import { phoneFileReadNames } from "./phone-files.ts";
import { phoneTextsTool } from "./phone-texts.ts";
import type { ControlServiceOptions } from "./service.ts";
import { pluginSources } from "./source-labels.ts";
import { workerFiles } from "./worker-files.ts";
import { bindT3WatchTools, listT3ThreadsTool } from "./t3-watch-tools.ts";
import { standingTools } from "./standing-instructions.ts";

const lists = {
  name: "read_errand_lists",
  description:
    "Read the owner's current Groceries.md and Shopping.md lists, including checked items and headings. A missing list is unknown. Pass a list's next as offset with its path for the next page.",
  inputSchema: z.strictObject({
    path: z.enum([errandNotes.groceries, errandNotes.shopping]).optional(),
    offset: z.int().nonnegative().optional(),
  }),
  validateRawArguments: true,
} as const;

function errands(notes: OperatorToolBinding): OperatorToolBinding {
  return {
    tools: [lists],
    async invoke(_name, args, call) {
      const input = lists.inputSchema.safeParse(args).data;
      if (!input || (input.offset !== undefined && !input.path))
        return { kind: "denied", reason: "Invalid list request." };
      const entries = await Promise.all(
        (input.path ? [input.path] : Object.values(errandNotes)).map(async (path) => {
          const item = await notes.invoke(
            obsidianReadNoteToolName,
            { path, ...(input.offset !== undefined && { offset: input.offset }) },
            call,
          );
          return item &&
            typeof item === "object" &&
            "kind" in item &&
            item.kind === "untrusted" &&
            "data" in item
            ? item.data
            : { path, unavailable: true };
        }),
      );
      return { kind: "untrusted", source: "obsidian", data: { lists: entries } };
    },
  };
}

type Options = Pick<
  ControlServiceOptions,
  | "obsidianRead"
  | "dashboardRead"
  | "fastmailRead"
  | "gmailLabelRead"
  | "googleCalendarRead"
  | "hindsight"
  | "portableRead"
  | "phoneReadings"
  | "phoneTexts"
  | "phoneContacts"
  | "phoneFiles"
  | "ownerConnections"
  | "googleContactsRead"
  | "googleDriveRead"
  | "procedureDiscovery"
  | "t3Watcher"
  | "watchRules"
  | "connectorEvents"
  | "operatorAvailabilitySnapshot"
  | "resolveArea"
  | "fetchLocalWeather"
>;
type Run =
  | { sessionId: string; signal: AbortSignal; forOwner?: boolean; commandId?: string }
  /** A call with somebody else. The owner is not on the line, so it has none of their cards. */
  | { sessionId: string; isCurrent: () => boolean }
  | {
      sessionId: string;
      scope: DaemonToolScope;
      isCurrent: () => boolean;
      callCalendar?: CallCalendarRead;
    };

function weather(options: Options, isCurrent: () => boolean): OperatorToolBinding {
  return {
    tools: [getCallWeather],
    async invoke(_name, args, { signal }) {
      const input = getCallWeather.inputSchema.safeParse(args);
      if (!input.success) return { kind: "denied", reason: "Invalid weather arguments" };
      const { area } = input.data;
      return currentWeather(options, { area, mayLocate: true, signal }, isCurrent);
    },
  };
}

/** The connector events that the owner is subscribed to. What else there is to subscribe to serves
 * only a next step that this work does not take. */
function subscriptions({ tools, invoke }: OperatorToolBinding): OperatorToolBinding {
  return {
    tools: tools.filter(({ name }) => name === LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME),
    invoke,
  };
}

/** A private owner request already has stateful bindings for these reads (including the list
 * reviewed before a rule edit). An independent run has no request, cards or connection. */
function independentReads(
  options: Options,
  ledger: Ledger,
  scope: DaemonToolScope,
  isCurrent: () => boolean,
): (OperatorToolBinding | undefined)[] {
  const rules = standingTools[0]!;
  const daemon = new DaemonToolPolicy(ledger, {
    availabilitySnapshot: options.operatorAvailabilitySnapshot,
    watchRules: options.watchRules,
  });
  const { googleContactsRead, connectorEvents } = options;
  const reads: (OperatorToolBinding | undefined)[] = [
    daemon.bindReminderRead(),
    daemon.bindRoutineRead(),
    daemon.bindStatusReads(),
    options.t3Watcher && {
      ...bindT3WatchTools(options.t3Watcher, isCurrent),
      tools: [listT3ThreadsTool],
    },
    connectorEvents && subscriptions(bindConnectorEventTools({ connectorEvents, isCurrent })),
    options.googleDriveRead?.bind(scope, isCurrent),
    googleContactsRead &&
      spokenContactLookup((prefix) => googleContactsRead.bind(scope, isCurrent, prefix)),
    options.procedureDiscovery?.bind(isCurrent),
    weather(options, isCurrent),
    {
      tools: [rules],
      async invoke(_name, args) {
        if (!rules.inputSchema.safeParse(args).success)
          return { kind: "denied", reason: "Invalid rule lookup." };
        return {
          kind: "untrusted",
          source: "daemon",
          data: { instructions: ledger.standingInstructions.list() },
        };
      },
    },
  ];
  const memory = options.hindsight?.bind({
    scope,
    trigger: "read-only",
    commandId: scope.dispatchId,
    isCurrent,
    claimRetain: () => false,
  });
  if (memory)
    reads.push({
      tools: memory.tools,
      async invoke(name, args, call) {
        const result = await memory.invoke(name, args, call.toolCallId, call.signal);
        if (result.kind !== "recall") return { kind: "unavailable" };
        return {
          kind: "untrusted",
          source: "hindsight",
          sourceLabels: recalledSources(result.value.results),
          data: { results: result.value.results, ...result.value.page },
        };
      },
    });
  return reads;
}

function extraReads(
  options: Options,
  isCurrent: () => boolean,
  binding: OperatorToolBinding,
): OperatorToolBinding {
  const portable = options.portableRead?.bind({ isCurrent });
  if (!portable) return binding;
  const own = new Set(binding.tools.map((tool) => tool.name));
  return combineOperatorToolBindings([
    binding,
    {
      tools: portable.tools.filter(
        ({ name }) =>
          !own.has(name) &&
          !phoneReadNames.has(name) &&
          name !== phoneTextsTool.name &&
          name !== phoneContactsTool.name &&
          !phoneFileReadNames.has(name),
      ),
      async invoke(name, args, call) {
        const result = await portable.invoke(name, args, call);
        if (result.kind !== "result") return result;
        const { plugin, data } = result.value;
        return {
          kind: "untrusted",
          source: "portable-mcp",
          sourceLabels: pluginSources(plugin),
          data,
        };
      },
    },
  ]);
}

const partialSearch = z.object({
  kind: z.literal("untrusted"),
  source: z.enum(["local-files", "obsidian"]),
  data: z.object({ complete: z.literal(false) }),
});

/** One read surface for the owner's private conversation, objectives, wakes and calls with
 * somebody else. The caller supplies the lifetime of that work. No connection is needed to read the
 * daemon's sources. */
export function ownerReads(options: Options, ledger: Ledger, run: Run): OperatorToolBinding {
  const { sessionId } = run;
  const isCurrent = "signal" in run ? () => !run.signal.aborted : run.isCurrent;
  const dashboard = options.dashboardRead?.();
  const notes = (options.obsidianRead?.() ?? dashboard)?.bind(isCurrent, {
    ignoreCase: true,
    paged: true,
  });
  const listReader = dashboard?.bind(isCurrent, { paged: true }) ?? notes;
  const scope =
    "scope" in run
      ? run.scope
      : {
          sessionId,
          taskId: sessionId,
          dispatchId: ("commandId" in run && run.commandId) || crypto.randomUUID(),
          ownerId: sessionId,
          connectionEpoch: 0,
          contextEpoch: 0,
          threadGeneration: 1,
        };
  const isWithOthers = !("scope" in run || "signal" in run);
  const directly = combineOperatorToolBindings([
    notes,
    listReader && errands(listReader),
    options.googleCalendarRead?.bind(isCurrent),
    options.fastmailRead?.bind(isCurrent),
    options.gmailLabelRead?.bind(scope, isCurrent),
    options.phoneReadings?.bind(!isWithOthers),
    options.phoneTexts?.bind(isCurrent),
    options.phoneContacts?.bind(isCurrent),
    options.phoneFiles?.bind(isCurrent, sessionId),
    ...(options.ownerConnections?.(isCurrent, sessionId, isWithOthers) ?? []),
    ...("scope" in run
      ? [run.callCalendar?.bind(isCurrent)]
      : independentReads(options, ledger, scope, isCurrent)),
  ]);
  const binding = "scope" in run ? directly : extraReads(options, isCurrent, directly);
  return {
    tools: binding.tools,
    async invoke(name, args, call) {
      const signal =
        "signal" in run
          ? call.signal
            ? AbortSignal.any([call.signal, run.signal])
            : run.signal
          : call.signal;
      const over = { kind: "denied", reason: "This read has ended." };
      if (signal?.aborted || !isCurrent()) return over;
      const result = await binding.invoke(name, args, { ...call, signal });
      if (!isCurrent()) return over;
      // The explorer's scan can time out while its conversation is still
      // current. Keep the matches that the walker collected before it stopped.
      if (
        signal?.aborted &&
        !("signal" in run && run.forOwner && partialSearch.safeParse(result).success)
      )
        return over;
      return result;
    },
  };
}

/** The worker's paged file reader also finds Markdown in a synced vault with no discovery list. */
export function ownerFiles(
  current: () => boolean,
  ledger: Ledger,
  folder?: string,
): OperatorToolBinding {
  const files = workerFiles(current, { ledger: ledger.database.filename }, folder);
  if (!folder) return files;
  const find = {
    name: "find_vault_notes",
    description:
      "Search the owner's synced notes by text, or list their paths. Narrow with a folder relative to the vault. Open a result with read_file.",
    inputSchema: z.strictObject({
      text: z.string().optional(),
      folder: z
        .string()
        .refine(
          (value) =>
            !value.startsWith("/") &&
            value
              .split("/")
              .every((part) => part === "." || (!part.startsWith(".") && !part.includes("\\"))),
        )
        .optional(),
    }),
    validateRawArguments: true,
  } as const;
  return combineOperatorToolBindings([
    files,
    {
      tools: [find],
      async invoke(_name, args, call) {
        const input = find.inputSchema.safeParse(args);
        if (!input.success) return { kind: "denied", reason: "Invalid notes query." };
        const found = await files.invoke(
          "find_files",
          { folder: join(folder, input.data.folder ?? ""), name: "**/*.md", text: input.data.text },
          call,
        );
        return found && typeof found === "object" && "kind" in found && found.kind === "untrusted"
          ? { ...found, source: "obsidian" }
          : found;
      },
    },
  ]);
}
