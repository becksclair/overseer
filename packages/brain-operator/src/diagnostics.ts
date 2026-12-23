import type { AssistantMessage, MutableModels } from "@earendil-works/pi-ai";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorResult,
} from "@overseer/operator-contract";
import type { ObservationRun } from "./computer-use.ts";
import type { fireworksRoute } from "./fireworks.ts";

/**
 * One step of a brain run for a host's private, local log. It can carry what the caller said, what
 * the model answered and the provider's own error text, so it must never reach a model or a
 * service. It never carries a request body, a header or an image.
 */
export type BrainDiagnostic = {
  type: string;
  threadId: string;
  /** The command that started the current run. */
  commandId?: string;
} & Record<string, unknown>;

type Route = ReturnType<typeof fireworksRoute>;
type Observe = (event: BrainDiagnostic) => void;

/** Whether a provider event carries any of the answer, its reasoning or a tool call. */
function hasOutput(event: unknown): boolean {
  const { type, choices } = (event ?? {}) as { type?: unknown; choices?: unknown };
  if (Array.isArray(choices))
    return choices.some((choice) =>
      Object.entries(choice?.delta ?? {}).some(
        ([key, value]) => key !== "role" && (Array.isArray(value) ? value.length : value),
      ),
    );
  return typeof type === "string" && (type.endsWith(".delta") || type === "content_block_delta");
}

const textIn = (message: AssistantMessage) =>
  message.content.flatMap((part) => (part.type === "text" ? part.text : [])).join("");

/** Reports one brain thread's runs to the host. Nothing here can change or fail a run. */
export class BrainTap {
  #commandId: string | undefined;
  #requests = 0;
  constructor(
    readonly threadId: string,
    readonly observe: Observe,
  ) {}

  note(type: string, fields: Record<string, unknown> = {}) {
    try {
      const commandId = this.#commandId;
      this.observe({ threadId: this.threadId, ...(commandId && { commandId }), ...fields, type });
    } catch {
      // A log must never affect the run it describes.
    }
  }

  action(action: OperatorAction, { tools, effort }: OperatorDispatchContext = {}) {
    const { commandId, kind } = action;
    this.note("brain.action", {
      commandId,
      kind,
      ...(action.kind === "prompt" && {
        text: action.text,
        background: action.background,
        delivery: action.delivery,
        transcriptTail: action.transcriptTail,
        attachments: action.attachments?.length,
        tools: tools?.tools.map(({ name }) => name),
        effort,
      }),
    });
  }

  answered(commandId: string, result: Promise<OperatorResult>) {
    void result.then(
      (answer) => this.note("brain.admission", { ...answer }),
      (error: unknown) => this.note("brain.admission", { commandId, error }),
    );
  }

  begin(commandId: string | undefined, fields: Record<string, unknown>) {
    this.#commandId = commandId;
    this.#requests = 0;
    this.note("brain.run_start", fields);
  }

  /** The same models, with each request, its first output and its full answer reported. */
  models(models: MutableModels): MutableModels {
    const streamSimple: MutableModels["streamSimple"] = (model, context, options) => {
      const request = ++this.#requests;
      const commandId = this.#commandId;
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const note = (type: string, fields: Record<string, unknown>) =>
        this.note(type, { ...(commandId && { commandId }), request, ...fields });
      note("model.start", {
        provider: model.provider,
        model: model.id,
        messages: context.messages.length,
        maxTokens: options?.maxTokens,
        reasoning: options?.reasoning,
      });
      let begun = false;
      const send = options?.fetch;
      const stream = models.streamSimple(model, context, {
        ...options,
        ...(send && {
          fetch: Object.assign(async (...sent: Parameters<typeof fetch>) => {
            try {
              const response = await send(...sent);
              note("model.response", { status: response.status, elapsedMs: elapsed() });
              return response;
            } catch (error) {
              note("model.request_failed", { error, elapsedMs: elapsed() });
              throw error;
            }
          }, send),
        }),
        onProviderStreamEvent: (event, from) => {
          if (!begun && hasOutput(event)) {
            begun = true;
            note("model.first_token", { elapsedMs: elapsed() });
          }
          return options?.onProviderStreamEvent?.(event, from);
        },
      });
      void stream.result().then(
        (message) =>
          note("model.end", {
            elapsedMs: elapsed(),
            stopReason: message.stopReason,
            rawStopReason: message.rawStopReason,
            errorMessage: message.errorMessage,
            usage: message.usage,
            responseId: message.responseId,
            responseModel: message.responseModel,
            text: textIn(message),
            toolCalls: message.content.flatMap((part) =>
              part.type === "toolCall"
                ? { id: part.id, name: part.name, arguments: part.arguments }
                : [],
            ),
          }),
        (error: unknown) => note("model.failed", { error, elapsedMs: elapsed() }),
      );
      return stream;
    };
    return new Proxy(models, {
      get(target, key) {
        if (key === "streamSimple") return streamSimple;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** The same desktop route, with a request the provider refused and that was sent again. */
  route(route: Route): Route {
    return {
      ...route,
      models: this.models(route.models),
      fetchFor: (transport) =>
        route.fetchFor(
          transport && {
            ...transport,
            admit: (resend) => {
              const admitted = transport.admit(resend);
              if (resend || !admitted) this.note("model.send", { resend, admitted });
              return admitted;
            },
          },
        ),
    };
  }

  /** Why a desktop step asked the model again, and the error behind a generic rejection. */
  observation(run: ObservationRun) {
    const stream = run.stream.bind(run);
    run.stream = (context, options, correction) => {
      if (correction) this.note("model.correction", { reason: correction });
      return stream(context, options, correction);
    };
    run.onError = (stage, error) => this.note("brain.step_failed", { stage, error });
  }
}
