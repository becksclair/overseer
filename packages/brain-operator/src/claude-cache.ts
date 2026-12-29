import { type Fields, isFields, listOf } from "./tools-again.ts";

/** Pi sends some messages as plain text, which is the same to Anthropic as one block of it. */
const blocksOf = ({ content }: Fields): Fields[] => {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  return listOf(content);
};

/** Anthropic refuses a request with more. */
const MOST_MARKS = 4;
/** The blocks that Pi marks too. */
const MARKED = new Set<unknown>(["text", "image", "tool_result", "tool_addition", "tool_removal"]);

/**
 * With a second mark for the cache in the conversation, where the last request of the owner that
 * already has an answer was first sent. Anthropic looks for what it has cached at most 20 blocks
 * before a mark. One request can add more with its tools, and the next one replaces what they
 * returned, so from the end alone nothing would be found and the whole conversation paid for again.
 */
export function claudeCacheMarks(body: unknown): unknown {
  if (!isFields(body) || !Array.isArray(body.messages)) return body;
  const messages: unknown[] = body.messages;
  const marks = [body.system, body.tools, ...messages.map((m) => isFields(m) && m.content)]
    .flatMap(listOf)
    .flatMap(({ cache_control }) => (cache_control ? [cache_control] : []));
  if (!marks.length || marks.length >= MOST_MARKS) return body;

  /** The last block before the answer that is being looked at, and whether tools returned any. */
  let end: { index: number; blocks: Fields[] } | undefined;
  let isOfTools = false;
  let isAnswered = false;
  for (let index = messages.length - 1; index >= -1; index--) {
    const message = messages[index];
    if (!isFields(message) || message.role === "assistant") {
      if (end && !isOfTools) break;
      isAnswered = true;
      end = undefined;
      isOfTools = false;
      continue;
    }
    if (!isAnswered) continue;
    const blocks = blocksOf(message);
    isOfTools ||= blocks.some(({ type }) => type === "tool_result");
    if (!end && blocks.length) end = { index, blocks };
  }
  const last = end?.blocks.at(-1);
  if (!end || !last || isOfTools || !MARKED.has(last.type) || last.cache_control) return body;

  const content = [...end.blocks.slice(0, -1), { ...last, cache_control: marks.at(-1) }];
  return {
    ...body,
    messages: messages.with(end.index, { ...(messages[end.index] as Fields), content }),
  };
}
