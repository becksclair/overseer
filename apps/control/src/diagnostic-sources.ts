import type { BrainDiagnostic } from "@overseer/brain-operator";
import type { LiveDiagnostic } from "@overseer/provider-openai";
import { diagnosticsOn, note } from "./diagnostic-note.ts";
import { withoutTypedText } from "./diagnostic-tools.ts";

/** What the voice gateway reports: turns, verdicts, routing, and everything she was told. */
export function noteLive({ type, voiceSessionId, ...detail }: LiveDiagnostic): void {
  note(type, { session: voiceSessionId, ...detail });
}

/**
 * What a brain run reports. A proposed input is kept with the length of its text only: where the
 * text would land is not known until the Mac has answered, and the tool's own event records it then.
 */
export function noteBrain({ type, threadId, commandId, ...detail }: BrainDiagnostic): void {
  const session = /^(?!routine:|ephemeral:)(.+)\/\d+$/u.exec(threadId)?.[1];
  const isAnalysisThread = threadId.startsWith("ephemeral:analysis-");
  const { toolCalls, text, background, ...rest } = detail as {
    toolCalls?: { id: string; name: string; arguments: unknown }[];
    text?: unknown;
    background?: unknown;
    [key: string]: unknown;
  };
  note(type, {
    session,
    task: commandId,
    ...(!session && { thread: threadId }),
    // Provider errors and future diagnostic fields may echo the whole private prompt.
    ...(isAnalysisThread
      ? {
          analysis: true,
          ...(typeof rest.elapsedMs === "number" && { elapsedMs: rest.elapsedMs }),
          ...(typeof rest.request === "number" && { request: rest.request }),
          ...(typeof rest.status === "number" && { status: rest.status }),
        }
      : rest),
    ...(text !== undefined &&
      (isAnalysisThread ? { textLength: typeof text === "string" ? text.length : 0 } : { text })),
    ...(background !== undefined &&
      (isAnalysisThread
        ? { backgroundLength: typeof background === "string" ? background.length : 0 }
        : { background })),
    ...(toolCalls && {
      // Analysis arguments can contain entire RAM-only findings.
      toolCalls: toolCalls.map(({ id, name, arguments: args }) =>
        isAnalysisThread
          ? { id, name }
          : { id, name, arguments: withoutScript(name, withoutTypedText(name, args)) },
      ),
    }),
  });
}

/**
 * A script of a plugin worker can write out the key of a draft. What it did is noted once it has run,
 * with its beginning, and by then every key that it used is known.
 */
function withoutScript(name: string, args: unknown) {
  const { code } = (args ?? {}) as { code?: unknown };
  return name === "codemode" && typeof code === "string"
    ? { code: { characters: code.length } }
    : args;
}

/** Sends a judge's request unchanged, and notes what it asked, the answer and how long it took. */
export function notedJudgeFetch(send: typeof fetch = fetch): typeof fetch {
  return Object.assign(async (...request: Parameters<typeof fetch>) => {
    if (!diagnosticsOn()) return send(...request);
    const started = performance.now();
    const latencyMs = () => Math.round(performance.now() - started);
    const asked = judged(request[1]?.body);
    try {
      const response = await send(...request);
      // A copy, so the judge still reads its own answer whatever happens to this one.
      void response
        .clone()
        .json()
        .then(
          (answer: unknown) =>
            note("judge", { ...asked, status: response.status, answer, latencyMs: latencyMs() }),
          (error: unknown) =>
            note("judge", { ...asked, status: response.status, error, latencyMs: latencyMs() }),
        );
      return response;
    } catch (error) {
      note("judge", { ...asked, error, latencyMs: latencyMs() });
      throw error;
    }
  }, send);
}

/** The part of a request that differs between calls. */
function judged(body: unknown) {
  try {
    const { input, questions } = JSON.parse(String(body)) as {
      input?: unknown;
      questions?: { name?: string }[];
    };
    // The wording of a question belongs to the app version, so its name identifies it.
    return { questions: questions?.map(({ name }) => name), input };
  } catch {
    return {};
  }
}
