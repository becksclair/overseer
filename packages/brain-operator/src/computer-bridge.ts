/**
 * Lets a model of another provider work on the computer. `ObservationRun` writes, checks and guards
 * each request as chat completions. Once it is checked, that request goes out through the model's
 * own route, which keeps its key, headers and limits, and the answer comes back as chat completions.
 * Nothing is kept between two requests.
 */
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  createModels,
  type Message,
  type Model,
  type MutableModels,
  normalizeContext,
  type ProviderStreams,
  type SimpleStreamOptions,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import { holdsToolPictures, type fireworksRoute } from "./fireworks.ts";

/** What a run on the computer sends its requests with. */
export type ComputerRoute = Pick<
  ReturnType<typeof fireworksRoute>,
  "models" | "model" | "fetchFor" | "streamOptions"
>;

type Transport = NonNullable<Parameters<ComputerRoute["fetchFor"]>[0]>;

/** Nothing listens there. A request that missed the bridge would go nowhere. */
const NOWHERE = "https://computer.invalid/v1";
/** The answer to one step. The model's own limit would take the room that the screen needs. */
const MAX_OUTPUT = 8192;

type Part = { type: string; text?: string; image_url?: { url: string } };
type WireMessage = {
  role: string;
  content?: string | Part[] | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
type WireTool = { function: { name: string; description: string; parameters: object } };
type Body = Record<string, unknown> & { messages: WireMessage[]; tools?: WireTool[] };

const PNG = "data:image/png;base64,";
const unexpected = () => new Error("Unexpected computer request");

const textOf = (content: WireMessage["content"]) =>
  typeof content === "string" ? content : (content ?? []).map(({ text }) => text ?? "").join("");

/**
 * The checked request in Pi's words. The instructions go in as the prompt, not as a message, so
 * that they come before everything else on each route.
 */
function contextOf(body: Body, tools: WireTool[], model: Model<any>): TranscriptContext {
  const [prompt, ...rest] = body.messages;
  if (prompt?.role !== "system") throw unexpected();
  const names = new Map<string, string>();
  const messages = rest.map((message): Message => {
    const { role, content, tool_calls = [], tool_call_id = "" } = message;
    const timestamp = 0;
    if (role === "system" || role === "developer")
      return { role: "system", content: textOf(content), timestamp };
    if (role === "tool")
      return {
        role: "toolResult",
        toolCallId: tool_call_id,
        toolName: names.get(tool_call_id) ?? "",
        content: [{ type: "text", text: textOf(content) }],
        isError: false,
        timestamp,
      };
    if (role === "user")
      return {
        role,
        content:
          typeof content === "string"
            ? content
            : (content ?? []).map(({ text, image_url }) => {
                if (!image_url) return { type: "text", text: text ?? "" };
                if (!image_url.url.startsWith(PNG)) throw unexpected();
                const data = image_url.url.slice(PNG.length);
                return { type: "image", mimeType: "image/png", data };
              }),
        timestamp,
      };
    if (role !== "assistant") throw unexpected();
    const text = textOf(content);
    for (const { id, function: called } of tool_calls) names.set(id, called.name);
    return {
      role,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: tool_calls.length ? "toolUse" : "stop",
      content: [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...tool_calls.map(({ id, function: { name, arguments: args } }) => ({
          type: "toolCall" as const,
          id,
          name,
          arguments: JSON.parse(args),
        })),
      ],
      timestamp,
    };
  });
  const offered = tools.map(({ function: { name, description, parameters } }): Tool => ({
    name,
    description,
    parameters,
  }));
  return normalizeContext({ systemPrompt: textOf(prompt.content), messages, tools: offered });
}

const FINISHED: Partial<Record<AssistantMessage["stopReason"], string>> = {
  stop: "stop",
  toolUse: "tool_calls",
  length: "length",
};

/** What one event of the answer is in the format that the checks read. */
function* chunksOf(event: AssistantMessageEvent, model: string) {
  const chunk = (delta: object, finish_reason: string | null = null, usage?: object) =>
    `data: ${JSON.stringify({
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage && { usage }),
    })}\n\n`;
  if (event.type === "text_delta") yield chunk({ content: event.delta });
  if (event.type !== "done") return;
  const { content, usage, stopReason } = event.message;
  // Only the calls of a whole answer count, so they are read from its end.
  const calls = content.flatMap((part) => (part.type === "toolCall" ? [part] : []));
  if (calls.length)
    yield chunk({
      tool_calls: calls.map((call, index) => ({
        index,
        // OpenAI's plan route puts the ID of its own item behind the one that a result refers to.
        id: call.id.split("|")[0],
        type: "function",
        function: {
          name: call.name,
          arguments: call.argumentsError ? "{" : JSON.stringify(call.arguments),
        },
      })),
    });
  yield chunk({}, FINISHED[stopReason], {
    prompt_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    completion_tokens: usage.output,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cacheRead,
      cache_write_tokens: usage.cacheWrite,
    },
    completion_tokens_details: { reasoning_tokens: usage.reasoning ?? 0 },
  });
  yield "data: [DONE]\n\n";
}

/** The chat with the model can hold its thinking, which would go out as something it said. */
function withoutThinking(context: TranscriptContext): TranscriptContext {
  const messages = context.messages.map((message) =>
    message.role === "assistant"
      ? { ...message, content: message.content.filter(({ type }) => type !== "thinking") }
      : message,
  );
  return { ...context, messages };
}

function chatApi(): ProviderStreams {
  const api = openAICompletionsApi();
  return {
    stream: (model, context, options) => api.stream(model, withoutThinking(context), options),
    streamSimple: (model, context, options) =>
      api.streamSimple(model, withoutThinking(context), options),
  };
}

export function bridgedComputerRoute(own: {
  models: MutableModels;
  model: Model<any>;
  /**
   * The model's own way out. It asks `admit` right before every send, and awaits `ready` before
   * each resend, as the owner can have begun to speak during the wait.
   */
  fetchWhile: (admit: () => boolean, ready: Transport["ready"]) => typeof fetch;
  options?: SimpleStreamOptions;
  /** Read for each request, as the owner can change the speed. */
  tier?: () => string | undefined;
}): ComputerRoute {
  const { id, name, provider, contextWindow, cost, thinkingLevelMap } = own.model;
  const model: Model<"openai-completions"> = {
    id,
    name,
    api: "openai-completions",
    provider,
    baseUrl: NOWHERE,
    reasoning: true,
    input: ["text", "image"],
    cost,
    contextWindow,
    maxTokens: MAX_OUTPUT,
    ...(thinkingLevelMap && { thinkingLevelMap }),
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
      thinkingFormat: "openai",
      // How the thread's session reaches the bridge, for the provider's prompt cache.
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: "openai",
    },
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: provider,
      name,
      baseUrl: NOWHERE,
      // The bridge never sends it. The real key is read by the model's own route.
      auth: {
        apiKey: { name, resolve: async () => ({ auth: { apiKey: "bridge" }, source: name }) },
      },
      models: [model],
      api: chatApi(),
    }),
  );

  async function send(transport: Transport, init: RequestInit | undefined): Promise<Response> {
    if (typeof init?.body !== "string") throw unexpected();
    const body = JSON.parse(init.body) as Body;
    const { messages, tools = [] } = body;
    const last = messages?.length - 1;
    if (
      body.model !== id ||
      body.stream !== true ||
      !(last >= 0) ||
      messages.some(
        (message, index) =>
          !holdsToolPictures(message) &&
          !(transport.image && index === last) &&
          Array.isArray(message.content) &&
          message.content.some(({ type }) => type === "image_url"),
      )
    )
      throw unexpected();
    transport.validate(body);

    // A report has no tools to call. The model still has to know those that it called before.
    const isReport = body.tool_choice === "none";
    let sends = 0;
    const tier = own.tier?.();
    const sessionId = new Headers(init.headers).get("session_id");
    const stream = own.models.streamSimple(
      own.model,
      contextOf(body, isReport ? tools : (body.tools ?? []), own.model),
      {
        ...own.options,
        ...(init.signal && { signal: init.signal }),
        ...(typeof body.reasoning_effort === "string" && {
          reasoning: body.reasoning_effort as NonNullable<SimpleStreamOptions["reasoning"]>,
        }),
        ...(isReport && { toolChoice: "none" }),
        ...(sessionId && { sessionId }),
        transport: "sse",
        fetch: own.fetchWhile(() => transport.admit(sends++ > 0), transport.ready),
        onPayload: (payload) =>
          withWholePictures({ ...(payload as object), ...(tier && { service_tier: tier }) }),
      },
    );

    const events = stream[Symbol.asyncIterator]();
    /** The next event with something in it. A failed answer throws. */
    const next = async () => {
      for (;;) {
        const { done, value } = await events.next();
        if (done) return;
        if (value.type === "error") throw new Error(value.error.errorMessage ?? "No answer");
        const text = [...chunksOf(value, id)].join("");
        if (text) return text;
      }
    };
    // A request that was refused fails here, before any of it counts as an answer.
    let ahead = await next();
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        async pull(controller) {
          try {
            const text = ahead ?? (await next());
            ahead = undefined;
            if (text === undefined) controller.close();
            else controller.enqueue(encoder.encode(text));
          } catch (error) {
            controller.error(error);
          }
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  return {
    models,
    model,
    streamOptions: { maxTokens: MAX_OUTPUT, maxRetries: 0 },
    fetchFor: (transport) =>
      (async (_input, init) => {
        if (!transport) throw unexpected();
        return send(transport, init);
      }) as typeof fetch,
  };
}

/** Points are in the pixels of the picture, so OpenAI must not make it smaller. */
function withWholePictures(body: Record<string, unknown>) {
  if (!Array.isArray(body.input)) return body;
  const input = body.input.map((item: { content?: unknown }) =>
    Array.isArray(item.content)
      ? {
          ...item,
          content: item.content.map((part: { type?: unknown }) =>
            part.type === "input_image" ? { ...part, detail: "original" } : part,
          ),
        }
      : item,
  );
  return { ...body, input };
}
