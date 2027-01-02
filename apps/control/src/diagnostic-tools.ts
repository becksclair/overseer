import { createHash } from "node:crypto";
import {
  describeComputerObservation,
  type OperatorToolBinding,
  type ProposalRejection,
  type WrongProposal,
} from "@overseer/operator-contract";
import { diagnosticsOn, note, protectText, withDiagnosticScope } from "./diagnostic-note.ts";

const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu;
const alias = (handle: string) =>
  `handle:${createHash("sha256").update(handle.toLowerCase()).digest("hex").slice(0, 8)}`;

type Text = (value: string, key: string) => unknown;
export function mapText(value: unknown, text: Text, key = ""): unknown {
  if (typeof value === "string") return text(value, key);
  if (Array.isArray(value)) return value.map((item) => mapText(item, text, key));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, mapText(item, text, name)]),
  );
}

/** A file handle lets its holder move that file. Its stand-in only shows which steps shared one. */
const withoutHandles = (name: string, value: unknown) =>
  name.includes("_standing_instruction")
    ? "[private instructions]"
    : name.startsWith("desktop_")
      ? mapText(value, (text) => text.replaceAll(uuid, alias))
      : value;

const typingTools = new Set(["desktop_type_text", "desktop_set_value"]);
const typedKeys = new Set(["text", "value", "key"]);
const isTyped = (name: string, key: string) =>
  name.startsWith("desktop_") &&
  (typedKeys.has(key) || (typingTools.has(name) && key !== "observation"));

/** Arguments with the length of any typed text in its place, for when its target is not known. */
export function withoutTypedText(name: string, args: unknown): unknown {
  return mapText(withoutHandles(name, args), (text, key) =>
    isTyped(name, key) ? { characters: text.length } : text,
  );
}

type Element = { id?: unknown; role?: unknown; states?: unknown };
const protectedName = /password|secure|protected/iu;
const describes = (element: Element, pattern: RegExp) =>
  [element.role, ...(Array.isArray(element.states) ? element.states : [])].some(
    (word) => typeof word === "string" && pattern.test(word),
  );

function elementsIn(value: unknown, depth = 0): Element[] {
  if (!value || typeof value !== "object" || depth > 4) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "elements" && Array.isArray(item) ? (item as Element[]) : elementsIn(item, depth + 1),
  );
}

/** Whether this input was aimed at a field that hides its text, going by what the Mac listed. */
function aimsAtProtected(args: unknown, elements: Element[]) {
  const target = (args as { element?: unknown } | undefined)?.element;
  return elements.some(
    (element) =>
      describes(element, protectedName) &&
      (element.id === target || (target === undefined && describes(element, /^focused$/iu))),
  );
}

type Outcome = { kind?: unknown; code?: unknown; reason?: unknown; cause?: unknown };
const refusedAsProtected = (outcome: Outcome | undefined) =>
  outcome?.cause === "protected" ||
  (typeof outcome?.reason === "string" &&
    /unprotected|became protected|secure (?:input|entry)/iu.test(outcome.reason));

/**
 * The same tools, with every call written to the local diagnostics log: its real arguments, the
 * text of its result, and how it ended. Names the log does not know are kept as they are.
 */
export function withToolDiagnostics<T extends OperatorToolBinding | false | undefined>(
  binding: T,
  task: { sessionId: string; commandId: string; taskId: string },
): T {
  if (!binding || !diagnosticsOn()) return binding;
  const scope = { session: task.sessionId, task: task.commandId };
  let listed: Element[] = [];
  note("tools.bound", { ...scope, taskId: task.taskId, tools: binding.tools.map((t) => t.name) });

  const finished = (
    name: string,
    args: unknown,
    started: number,
    end: { result: unknown } | { error: unknown },
    aborted: boolean,
  ) => {
    const durationMs = Math.round(performance.now() - started);
    const before = listed;
    const failed = "error" in end;
    const observed = failed ? undefined : describeComputerObservation(end.result);
    const value = failed ? undefined : observed ? (observed.data ?? "[image only]") : end.result;
    // Other tools wrap their answer, so its own kind and code are one level down.
    const outcome = ((value as { data?: unknown } | undefined)?.data ?? value) as
      | Outcome
      | undefined;
    const now = elementsIn(value);
    if (now.length) listed = now;

    const hidden =
      refusedAsProtected(outcome) || aimsAtProtected(args, before) || aimsAtProtected(args, now);
    if (hidden) mapText(args, (text, key) => (isTyped(name, key) && protectText(text), undefined));
    // It may have reached any field, so the text is treated as if it was a protected one.
    const unknown = failed || aborted || outcome?.kind === "cancelled";
    note("tool", {
      name,
      args: hidden || unknown ? withoutTypedText(name, args) : withoutHandles(name, args),
      ...(hidden && { protectedField: true }),
      outcome: failed ? "threw" : (outcome?.kind ?? "returned"),
      code: outcome?.code,
      reason: outcome?.reason,
      durationMs,
      ...(aborted && { aborted }),
      ...(failed ? { error: end.error } : { result: withoutHandles(name, value) }),
    });
  };

  const { desktop } = binding;
  return {
    ...binding,
    // Preserve dynamic `tools` getters (e.g., ExternalPhoneToolPolicy.wrapBinding / tool_search).
    get tools() {
      return binding.tools;
    },
    ...(desktop && {
      desktop: {
        ...desktop,
        ...(desktop.canReport && {
          canReport(claim: "observed" | "effect" | undefined) {
            const allowed = desktop.canReport!(claim);
            note(allowed ? "report.allowed" : "report.withheld", { ...scope, claim });
            return allowed;
          },
        }),
        ...(desktop.onRejected && {
          onRejected(stage: ProposalRejection, wrong?: WrongProposal) {
            note("proposal.rejected", { ...scope, stage, wrong });
            desktop.onRejected!(stage, wrong);
          },
        }),
        onCorrected(stage: ProposalRejection, wrong?: WrongProposal) {
          note("proposal.corrected", { ...scope, stage, wrong });
          desktop.onCorrected?.(stage, wrong);
        },
      },
    }),
    invoke(name, args, call) {
      const started = performance.now();
      return withDiagnosticScope({ ...scope, step: call?.toolCallId }, () => {
        note("tool.start", { name, args: withoutTypedText(name, args) });
        const end = (how: Parameters<typeof finished>[3]) => {
          try {
            finished(name, args, started, how, call?.signal?.aborted ?? false);
          } catch (error) {
            note("log.error", { error });
          }
        };
        try {
          const result = binding.invoke(name, args, call);
          if (!(result instanceof Promise)) {
            end({ result });
            return result;
          }
          return result.then(
            (value) => {
              end({ result: value });
              return value;
            },
            (error: unknown) => {
              end({ error });
              throw error;
            },
          );
        } catch (error) {
          end({ error });
          throw error;
        }
      });
    },
  };
}
