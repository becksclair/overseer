/**
 * Brings tools back by name. A run has exactly the tools that its request brought, and Pi records
 * each difference to the run before. One that has a single tool of its own, such as a report from
 * the background, therefore takes the whole list away, and the next request declares all of it
 * again. The provider still has those definitions, higher up in the same conversation. Only what is
 * sent changes here: Pi's record, and with it what a run can call, stays as it is.
 *
 * Each function looks only at what comes before a declaration, so what was sent once is sent the
 * same way in every later request, and stays in the provider's cache.
 */

export type Fields = Record<string, unknown>;
export const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const listOf = (value: unknown) => (Array.isArray(value) ? value.filter(isFields) : []);

/**
 * OpenAI keeps every tool that an `additional_tools` item declared. Pi can only say in words that one
 * is gone, so words are enough to bring it back.
 */
export function codexToolsAgain(body: unknown): unknown {
  if (!isFields(body) || !Array.isArray(body.input)) return body;
  const declared = new Map<unknown, string>();
  const input = body.input.flatMap((item: unknown) => {
    if (!isFields(item) || item.type !== "additional_tools") return [item];
    const again: unknown[] = [];
    const tools = listOf(item.tools).filter((tool) => {
      const definition = JSON.stringify(tool);
      const isKnown = declared.get(tool.name) === definition;
      declared.set(tool.name, definition);
      if (isKnown) again.push(tool.name);
      return !isKnown;
    });
    if (!again.length) return [item];
    const names = again.map((name) => `- ${String(name)}`).join("\n");
    return [
      {
        role: item.role,
        content: `The following tools are available again, as they were last declared above:\n${names}`,
      },
      ...(tools.length ? [{ ...item, tools }] : []),
    ];
  });
  return { ...body, input };
}

/**
 * Anthropic takes a reference to a tool of the request's own list. One that was only defined in a
 * message, or that a message has defined anew since, is defined again, as nothing in its
 * documentation says what a reference to it would bring back.
 */
export function claudeToolsAgain(body: unknown): unknown {
  if (!isFields(body) || !Array.isArray(body.messages)) return body;
  const declared = new Map(listOf(body.tools).map((tool) => [tool.name, definitionOf(tool)]));
  const messages = body.messages.map((message: unknown) => {
    if (!isFields(message) || message.role !== "system" || !Array.isArray(message.content))
      return message;
    const content = message.content.map((block: unknown) => {
      if (!isFields(block) || block.type !== "tool_addition" || !isFields(block.tool)) return block;
      const { definition } = block.tool;
      if (!isFields(definition)) return block;
      const { name } = definition;
      if (declared.get(name) === definitionOf(definition))
        return { ...block, tool: { type: "tool_reference", name } };
      declared.delete(name);
      return block;
    });
    return { ...message, content };
  });
  return { ...body, messages };
}

/** The mark for the cache is on the last tool of the list, and is no part of its definition. */
const definitionOf = (tool: Fields) => JSON.stringify({ ...tool, cache_control: undefined });
