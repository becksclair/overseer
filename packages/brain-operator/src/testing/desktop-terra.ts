/**
 * The synthetic Terra arm needs Responses for High reasoning with function tools.
 * Translate only after the same Pi history, image and grant checks as Fireworks.
 * Each request is stateless. No response handles, reasoning or extra tools cross turns.
 */
type Json = Record<string, unknown>;
const model = "gpt-6.1-terra";
const invalid = () => new Error("Invalid Terra response");

function requireShape(ok: unknown): asserts ok {
  if (!ok) throw invalid();
}
function row(x: unknown): Json {
  requireShape(x && typeof x === "object" && !Array.isArray(x));
  return x as Json;
}
function list(x: unknown): Json[] {
  requireShape(Array.isArray(x));
  return x.map(row);
}
function string(x: unknown) {
  requireShape(typeof x === "string");
  return x;
}

function part(p: Json) {
  if (p.type === "text") return { type: "input_text", text: string(p.text) };
  requireShape(p.type === "image_url");
  const url = string(row(p.image_url).url);
  requireShape(url.startsWith("data:image/png;base64,"));
  return { type: "input_image", image_url: url };
}

function encode(body: Json) {
  requireShape(
    body.model === model &&
      body.stream === true &&
      body.store === false &&
      body.service_tier === "priority" &&
      body.reasoning_effort === "high" &&
      body.max_completion_tokens === 8192,
  );
  const input: Json[] = [];
  for (const { role, content, tool_call_id, tool_calls } of list(body.messages)) {
    if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: string(tool_call_id),
        output: string(content),
      });
      continue;
    }
    requireShape(
      role === "system" || role === "developer" || role === "user" || role === "assistant",
    );
    if (content != null && content !== "") {
      if (Array.isArray(content)) {
        const parts = list(content);
        if (role === "user") input.push({ role, content: parts.map(part) });
        else
          input.push({
            role,
            content: parts
              .map((p) => {
                requireShape(p.type === "text");
                return string(p.text);
              })
              .join(""),
          });
      } else input.push({ role, content: string(content) });
    }
    if (tool_calls != null) {
      requireShape(role === "assistant");
      for (const call of list(tool_calls)) {
        requireShape(call.type === "function");
        const fn = row(call.function);
        input.push({
          type: "function_call",
          call_id: string(call.id),
          name: string(fn.name),
          arguments: string(fn.arguments),
        });
      }
    }
  }
  requireShape(input.length > 0);
  const tools = list(body.tools ?? []).map((t) => {
    requireShape(t.type === "function");
    const fn = row(t.function);
    // Responses otherwise makes optional function arguments required.
    return {
      type: "function",
      name: string(fn.name),
      description: string(fn.description),
      parameters: row(fn.parameters),
      strict: false,
    };
  });
  const choice = body.tool_choice;
  requireShape(
    choice === undefined || choice === "auto" || choice === "required" || choice === "none",
  );
  return {
    model,
    input,
    reasoning: { effort: "high" },
    service_tier: "priority",
    store: false,
    stream: true,
    max_output_tokens: body.max_completion_tokens,
    ...(tools.length && { tools }),
    ...(choice && { tool_choice: choice }),
    ...(body.parallel_tool_calls !== undefined && {
      parallel_tool_calls: body.parallel_tool_calls,
    }),
  };
}

function output(response: Json) {
  requireShape(
    response.status === "completed" &&
      !response.error &&
      response.model === model &&
      (response.reasoning == null ||
        row(response.reasoning).effort == null ||
        row(response.reasoning).effort === "high"),
  );
  const calls: Json[] = [],
    text: string[] = [];
  for (const item of list(response.output)) {
    if (item.type === "reasoning") continue;
    requireShape(item.status === "completed");
    if (item.type === "function_call") {
      // The public call_id correlates function outputs. The provider item id does not.
      // Keep argument text verbatim for the existing Pi validation and repair path.
      calls.push({
        type: "function",
        index: calls.length,
        id: string(item.call_id),
        function: { name: string(item.name), arguments: string(item.arguments) },
      });
    } else {
      requireShape(item.type === "message" && item.role === "assistant");
      for (const p of list(item.content)) {
        requireShape(p.type === "output_text");
        text.push(string(p.text));
      }
    }
  }
  requireShape(calls.length || text.length);
  const u = response.usage ? row(response.usage) : undefined;
  const finalUsage = u
    ? {
        prompt_tokens: u.input_tokens,
        completion_tokens: u.output_tokens,
        total_tokens: u.total_tokens,
        prompt_tokens_details: { cached_tokens: row(u.input_tokens_details ?? {}).cached_tokens },
        completion_tokens_details: {
          reasoning_tokens: row(u.output_tokens_details ?? {}).reasoning_tokens,
        },
      }
    : undefined;
  const content = {
    role: "assistant",
    ...(calls.length && { tool_calls: calls }),
    ...(text.length && { content: text.join("") }),
  };
  const chunk = (delta: Json, finish_reason: string | null, usage?: unknown) =>
    "data: " +
    JSON.stringify({
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta, finish_reason }],
      usage,
    }) +
    "\n\n";
  return new Response(
    chunk(content, null) +
      chunk({}, calls.length ? "tool_calls" : "stop", finalUsage) +
      "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

/** The native meter sees every delta first. Only the authoritative completed batch may run. */
async function decode(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) throw invalid();
      const lines = (pending + utf8.decode(next.value, { stream: true })).split("\n");
      pending = lines.pop()!;
      requireShape(pending.length <= 1024 * 1024);
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        requireShape(line.length <= 1024 * 1024);
        const event = row(JSON.parse(line.slice(5)));
        if (event.type === "response.completed") return output(row(event.response));
        if (
          ["response.failed", "response.incomplete", "response.cancelled", "error"].includes(
            string(event.type),
          )
        )
          throw invalid();
      }
    }
  } catch {
    // Do not surface parse exceptions or echoed provider content in the daemon.
    throw invalid();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export const terraResponses = { encode, decode };
