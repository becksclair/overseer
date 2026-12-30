/**
 * Counts what each request to Claude would take, and what of it Anthropic would have cached, as it
 * bills it: the cache holds what came before a mark for five minutes, and each use begins those anew.
 * It looks for what it holds at 20 places from a mark back, the mark being the first. Calls in a row
 * are one place, and so are their results.
 */
import { createHash } from "node:crypto";
import { type Fields, isFields, listOf } from "../tools-again.ts";
import type { MessagesRequest } from "./anthropic-fixture.ts";

const KEPT_MS = 5 * 60_000;
const PLACES = 20;
const IN_A_ROW = new Set<unknown>(["tool_use", "tool_result"]);
/** From what Claude counted in a real chat with tools of these sizes. */
const CHARS_PER_TOKEN = { tool: 2.55, words: 3.5 };

type Block = { type: unknown; key: string; tokens: number; isMarked: boolean };

export type Metered = {
  at: number;
  /** What the cache had, what was written to it, and what came after the last mark. */
  read: number;
  write: number;
  input: number;
  total: number;
  /** The tool definitions in it, wherever they stand. */
  definitions: readonly { name: string; text: string }[];
  definitionTokens: number;
  /** The definition of each tool that Claude can call by the end of the request. */
  available: ReadonlyMap<string, string>;
};

/** The definition that a block of a message brings, if any. A reference to a tool is none. */
function definitionIn({ type, tool }: Fields): Fields[] {
  const definition = type === "tool_addition" && isFields(tool) && tool.definition;
  return isFields(definition) ? [definition] : [];
}

const nameOf = (tool: Fields) => String(tool.name);
const textOfDefinition = (tool: Fields) => JSON.stringify({ ...tool, cache_control: undefined });

/** What is left once every change in the messages has been made to the request's own list. */
function availableIn({ tools, messages }: MessagesRequest): Map<string, string> {
  const list = listOf(tools);
  /** Each definition as it was last given, also of a tool that is not available. */
  const defined = new Map(list.map((tool) => [nameOf(tool), textOfDefinition(tool)]));
  const available = new Set(list.filter(isSent).map(nameOf));
  for (const { type, tool } of messages.flatMap(({ content }) => listOf(content))) {
    if (!isFields(tool)) continue;
    const definition = isFields(tool.definition) ? tool.definition : undefined;
    const name = nameOf(definition ?? tool);
    if (definition) defined.set(name, textOfDefinition(definition));
    if (type === "tool_addition") available.add(name);
    if (type === "tool_removal") available.delete(name);
  }
  return new Map([...available].map((name) => [name, defined.get(name)!]));
}

const isSent = (tool: Fields) => !tool.defer_loading;

const listed = (content: unknown): Fields[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : listOf(content);

function blockOf(where: string, content: Fields): Block {
  const { cache_control: mark, signature: _, ...rest } = content;
  const isTool = where === "tool" || definitionIn(content).length > 0;
  const said = isTool ? JSON.stringify(rest) : Object.values(rest).map(textOf).join(" ");
  return {
    type: content.type,
    key: `${where} ${JSON.stringify(rest)}`,
    tokens: Math.ceil(said.length / CHARS_PER_TOKEN[isTool ? "tool" : "words"]),
    isMarked: !!mark,
  };
}

const blocksOf = ({ tools, system, messages }: MessagesRequest): Block[] => [
  ...listOf(tools)
    .filter(isSent)
    .map((tool) => blockOf("tool", tool)),
  ...listed(system).map((part) => blockOf("system", part)),
  ...messages.flatMap(({ role, content }) =>
    listed(content).map((part) => blockOf(String(role), part)),
  ),
];
const textOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

export function claudeMeter() {
  /** When each beginning of a request is forgotten. */
  const kept = new Map<string, number>();

  return (request: MessagesRequest): Metered => {
    const at = Date.now();
    const blocks = blocksOf(request);
    const hash = createHash("sha256");
    let sum = 0;
    let place = 0;
    const ends = blocks.map(({ type, key, tokens, isMarked }, index) => {
      hash.update(key).update("\0");
      sum += tokens;
      if (!IN_A_ROW.has(type) || type !== blocks[index - 1]?.type) place++;
      return { upTo: sum, place, isMarked, prefix: hash.copy().digest("hex") };
    });
    const marks = ends.flatMap(({ isMarked }, index) => (isMarked ? [index] : []));
    const found = marks
      .flatMap((mark) =>
        ends.slice(0, mark + 1).filter((end) => end.place > ends[mark]!.place - PLACES),
      )
      .filter(({ prefix }) => (kept.get(prefix) ?? 0) > at)
      .toSorted((a, b) => b.upTo - a.upTo)[0];
    const read = found?.upTo ?? 0;
    const marked = marks.length ? ends[marks.at(-1)!]!.upTo : 0;
    for (const { prefix } of [...marks.map((mark) => ends[mark]!), ...(found ? [found] : [])])
      kept.set(prefix, at + KEPT_MS);

    const tools = [
      ...listOf(request.tools).filter(isSent),
      ...request.messages.flatMap(({ content }) => listOf(content).flatMap(definitionIn)),
    ];
    const definitions = tools.map((tool) => ({
      name: nameOf(tool),
      text: textOfDefinition(tool),
    }));
    return {
      at,
      read,
      write: Math.max(0, marked - read),
      input: sum - Math.max(read, marked),
      total: sum,
      definitions,
      available: availableIn(request),
      definitionTokens: definitions.reduce(
        (all, { text }) => all + Math.ceil(text.length / CHARS_PER_TOKEN.tool),
        0,
      ),
    };
  };
}
