/**
 * Neutral context compaction helpers for `@overseer/brain-operator` (ADR 0001: no Pi types in exports).
 */

export type CompactionThresholds = {
  backgroundTriggerTokens: number;
  compactAtTokens: number;
  keepRecentTokens: number;
};

export type CompactionSummarizeInput = {
  messages: readonly unknown[];
  previousSummary?: string;
  signal?: AbortSignal;
};

export type CompactionConfig = Partial<CompactionThresholds> & {
  enabled?: boolean;
  modelOverrides?: Record<string, Partial<CompactionThresholds>>;
  summarize?: (input: CompactionSummarizeInput) => Promise<string>;
  /** For all the requests of one summary together, because a turn may be waiting for it. */
  limitMs?: number;
  whileAway?: Partial<AwayTimes>;
};

/** When a chat that the owner has left is condensed. */
export type AwayTimes = {
  /** How long after the last request a summary is written. The provider's cache still has it all. */
  prepareAfterMs: number;
  /** How long after the last message the summary takes the place of what it covers. */
  applyAfterMs: number;
  /** A summary that saves less is not worth what is lost of the words. */
  minFreedTokens: number;
};

export type CompactionCut<T = unknown> = {
  cutIndex: number;
  toSummarize: T[];
  toKeep: T[];
};

export type CompactionRecordPayload = {
  summary: string;
  firstKeptSequence: number;
  /**
   * The last message that the summary was written with, if it had more at hand than what it covers.
   * If anything up to there is taken back, the summary goes too.
   */
  readThrough?: number;
  tokensBefore: number;
  tokensAfter: number;
  compactedAt: string;
  model?: string;
  /** Where to find, word for word, what was said in the messages that the summary covers. */
  told?: string;
  /**
   * In a thread that goes on from another one: the commands of the prompts that the summary covers,
   * as their messages did not come along.
   */
  prompts?: readonly string[];
};

export const DEFAULT_COMPACTION_CONFIG: Readonly<CompactionThresholds> = {
  backgroundTriggerTokens: 360_000,
  compactAtTokens: 400_000,
  keepRecentTokens: 40_000,
};

/**
 * Claude reads its whole window well and what it has cached costs little, so its chats stay whole
 * for longer. The rest of the million is room for the answer, and for an estimate that is too low
 * because the last request went to another model.
 */
export const CLAUDE_COMPACTION_CONFIG: Readonly<CompactionThresholds> = {
  backgroundTriggerTokens: 630_000,
  compactAtTokens: 700_000,
  keepRecentTokens: 40_000,
};

/** Claude keeps what it has cached for five minutes. */
export const DEFAULT_AWAY_TIMES: Readonly<AwayTimes> = {
  prepareAfterMs: 4 * 60_000,
  applyAfterMs: 60 * 60_000,
  minFreedTokens: 50_000,
};

export const COMPACTION_SUMMARY_PREFIX = "[Compacted conversation summary]\n";

const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1_200;
/** For the size of a request, high enough for code and for scripts with one token per character. */
const BYTES_PER_TOKEN = 3;
/** What is given of one tool result, and of the arguments of one call. */
const MAX_TOOL_CHARS = 2_000;
const MIN_EXTRACT_CHARS = 4_000;

const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context_length_exceeded/i,
  /maximum context length/i,
  /context window(?:\s+(?:exceeded|limit|full|overflow))?/i,
  /exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context/i,
  /prompt is too long/i,
  /input is too long/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /exceeds?\s+(?:the\s+)?maximum\s+(?:number\s+of\s+)?tokens/i,
  /maximum number of tokens/i,
  /reduce the length of the messages/i,
];

type MessageLike = {
  role?: unknown;
  content?: unknown;
  timestamp?: unknown;
  stopReason?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  toolsAdded?: unknown;
  toolsRemoved?: unknown;
  sections?: unknown;
  usage?: {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    totalTokens?: unknown;
  };
};

function asMessage(value: unknown): MessageLike | undefined {
  return value !== null && typeof value === "object" ? (value as MessageLike) : undefined;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Resolves effective compaction thresholds for `modelId` and `contextWindow`, applying per-model
 * overrides and clamping safely when `contextWindow` is smaller than the configured ceiling.
 * `defaults` are those of the model's provider.
 */
export function effectiveCompactionThresholds(
  modelId: string,
  contextWindow: number,
  config?: CompactionConfig,
  defaults: Readonly<CompactionThresholds> = DEFAULT_COMPACTION_CONFIG,
): CompactionThresholds {
  const override = config?.modelOverrides?.[modelId];
  let compactAtTokens =
    override?.compactAtTokens ?? config?.compactAtTokens ?? defaults.compactAtTokens;
  let backgroundTriggerTokens =
    override?.backgroundTriggerTokens ??
    config?.backgroundTriggerTokens ??
    defaults.backgroundTriggerTokens;
  let keepRecentTokens =
    override?.keepRecentTokens ?? config?.keepRecentTokens ?? defaults.keepRecentTokens;

  if (Number.isFinite(contextWindow) && contextWindow > 0) {
    compactAtTokens = Math.min(compactAtTokens, Math.floor(contextWindow * 0.85));
  }
  compactAtTokens = Math.max(1, Math.floor(compactAtTokens));
  backgroundTriggerTokens = Math.max(
    0,
    Math.min(Math.floor(backgroundTriggerTokens), Math.floor(compactAtTokens * 0.9)),
  );
  keepRecentTokens = Math.max(
    0,
    Math.min(Math.floor(keepRecentTokens), Math.floor(compactAtTokens * 0.25)),
  );

  return {
    backgroundTriggerTokens,
    compactAtTokens,
    keepRecentTokens,
  };
}

/** Fast heuristic token estimate for a single message (char/4 + fixed image token estimate). */
export function estimateMessageTokens(message: unknown): number {
  const msg = asMessage(message);
  if (!msg) return 0;

  let chars = 0;
  let imageTokens = 0;

  if (typeof msg.content === "string") {
    chars += msg.content.length;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const block = part as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") {
        chars += block.text.length;
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        chars += block.thinking.length;
      } else if (block.type === "toolCall") {
        if (typeof block.name === "string") chars += block.name.length;
        chars += safeJsonStringify(block.arguments).length;
      } else if (block.type === "image" || block.type === "image_url") {
        imageTokens += IMAGE_TOKENS;
      } else {
        chars += safeJsonStringify(block).length;
      }
    }
  }

  if (msg.role === "system") {
    if (Array.isArray(msg.toolsAdded) && msg.toolsAdded.length) {
      chars += safeJsonStringify(msg.toolsAdded).length;
    }
    if (Array.isArray(msg.toolsRemoved) && msg.toolsRemoved.length) {
      chars += safeJsonStringify(msg.toolsRemoved).length;
    }
  }

  return Math.ceil(chars / CHARS_PER_TOKEN) + imageTokens;
}

/**
 * How many of the tokens that an answer reported went with messages that were replaced since. Less
 * than nothing if what took their place is longer.
 */
const replacedSince = new WeakMap<object, number>();

/**
 * Notes that `replacements` take the place of some of `messages`. The answers after them reported
 * what the request took before that, and the next one reports it as it is then.
 */
export function noteReplaced(
  messages: readonly unknown[],
  replacements: ReadonlyMap<unknown, unknown>,
): void {
  let tokens = 0;
  for (const message of messages) {
    const replacement = replacements.get(message);
    if (replacement !== undefined)
      tokens += estimateMessageTokens(message) - estimateMessageTokens(replacement);
    const msg = asMessage(message);
    if (tokens && msg?.role === "assistant")
      replacedSince.set(msg, (replacedSince.get(msg) ?? 0) + tokens);
  }
}

/** Answers to requests that held only a part of the thread, so their usage says nothing of all of it. */
const fromPart = new WeakSet<object>();
export const noteFromPart = (message: object) => void fromPart.add(message);

function assistantUsageTokens(message: MessageLike): number {
  if (message.role !== "assistant" || !message.usage || fromPart.has(message)) return 0;
  if (message.stopReason === "aborted" || message.stopReason === "error") return 0;
  const total = finiteNonNegative(message.usage.totalTokens);
  if (total > 0) return total;
  const input = finiteNonNegative(message.usage.input);
  const cacheRead = finiteNonNegative(message.usage.cacheRead);
  const cacheWrite = finiteNonNegative(message.usage.cacheWrite);
  const output = finiteNonNegative(message.usage.output);
  return input + cacheRead + cacheWrite + output;
}

type ToolLike = { name?: unknown } | null | undefined;

const changesTools = (message: unknown): boolean => {
  const { role, toolsAdded, toolsRemoved } = asMessage(message) ?? {};
  return role === "system" && !!(toolsAdded || toolsRemoved);
};

/**
 * `messages` with each tool that is only named when they are sent, and not defined again, as its
 * name. It follows Claude's rule in `tools-again.ts`: the first list has the tool as it is, and
 * nothing has redefined it since. ChatGPT is sent no more than that.
 */
function asSent(messages: readonly unknown[]): readonly unknown[] {
  let first: Map<unknown, string> | undefined;
  return messages.map((message) => {
    const msg = asMessage(message);
    if (msg?.role !== "system" || !Array.isArray(msg.toolsAdded) || !msg.toolsAdded.length)
      return message;
    const tools = msg.toolsAdded.map((tool: ToolLike) => ({
      tool,
      name: tool?.name,
      definition: safeJsonStringify(tool),
    }));
    if (!first) {
      first = new Map(tools.map(({ name, definition }) => [name, definition]));
      return message;
    }
    const toolsAdded: unknown[] = [];
    for (const { tool, name, definition } of tools) {
      const isNamed = first.get(name) === definition;
      if (!isNamed) first.delete(name);
      toolsAdded.push(isNamed ? name : tool);
    }
    return { ...msg, toolsAdded };
  });
}

/**
 * `messages` with one list of tools in front, wherever the provider begins its cache anew: behind a
 * summary, and at a request that comes `forgottenAfterMs` after the one before. All of it is written
 * again there, so the changes to the tools up to that request need not be. In front are its own
 * tools and those of the request before, as either may return, and the last change says which are
 * gone. The times alone decide, so each later request begins as this one did, also after a restart.
 * One tool stays in front for Claude when neither request had any: the first to return would be put
 * there, ahead of all that Claude has cached by then. No other provider has a list in front.
 */
export function withToolsInFront<T extends object>(
  messages: readonly T[],
  forgottenAfterMs = Infinity,
  now = Date.now(),
): readonly T[] {
  const [lead, ...others] = messages;
  if (asMessage(lead)?.role !== "system") return messages;
  const summarizedAt = Number(asMessage(messages.find(isCompactionSummaryMessage))?.timestamp ?? 0);
  let isSummarySent = !summarizedAt;
  let sentAt = Infinity;
  let end = 0;
  const request = (index: number, at: number) => {
    const isFirst = !isSummarySent && at >= summarizedAt;
    if (isFirst || at - sentAt >= forgottenAfterMs) end = index;
    isSummarySent ||= isFirst;
    sentAt = at;
  };
  for (const [index, message] of others.entries()) {
    const { role, timestamp } = asMessage(message)!;
    if (role === "assistant") request(index, Number(timestamp));
  }
  if (asMessage(others.at(-1))?.role !== "assistant")
    request(others.length, Math.max(now, summarizedAt));
  const last = others.slice(0, end).findLastIndex(changesTools);
  if (last < 0) return messages;

  const defined = new Map<unknown, ToolLike>();
  const current = new Set<unknown>();
  let before = new Set<unknown>();
  for (const message of [lead!, ...others.slice(0, end)]) {
    const { role, toolsAdded, toolsRemoved } = asMessage(message)!;
    if (role === "assistant") before = new Set(current);
    if (role !== "system") continue;
    for (const tool of (toolsRemoved ?? []) as ToolLike[]) current.delete(tool?.name);
    for (const tool of (toolsAdded ?? []) as ToolLike[]) {
      defined.set(tool?.name, tool);
      current.add(tool?.name);
    }
  }
  const [first] = defined.keys();
  const isClaude = Number.isFinite(forgottenAfterMs);
  if (isClaude && first && !current.size && !before.size) before.add(first);
  const toolsAdded = [...defined].flatMap(([name, tool]) =>
    current.has(name) || before.has(name) ? [tool] : [],
  );
  const gone = [...before].filter((name) => !current.has(name)).map((name) => ({ name }));
  return [
    { ...lead!, toolsAdded },
    ...others.flatMap((message, index) => {
      if (index > last || !changesTools(message)) return [message];
      const { toolsAdded: _, toolsRemoved: __, ...rest } = message as T & MessageLike;
      if (index === last && gone.length) return [{ ...rest, toolsRemoved: gone } as unknown as T];
      return rest.content || rest.sections ? [rest as unknown as T] : [];
    }),
  ];
}

/**
 * The messages before a request that are given to it when it gets only its own: what `isKept` says,
 * and in front the tools as they are by then.
 */
export function partBefore<T extends object>(
  messages: readonly T[],
  isKept: (message: T) => boolean,
) {
  return withToolsInFront(messages, 0, Infinity).filter((message, index) =>
    asMessage(message)?.role === "system" ? index === 0 || changesTools(message) : isKept(message),
  );
}

const sum = (tokens: readonly number[]) => tokens.reduce((total, more) => total + more, 0);

/**
 * Estimates total context tokens for `messages`, preferring provider-reported usage on the latest
 * applicable assistant turn plus heuristic estimates for all messages after it.
 */
export function estimateMessagesTokens(messages: readonly unknown[]): number {
  let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
  let lastUsageIndex = -1;
  let lastUsage: MessageLike | undefined;

  for (let i = 0; i < messages.length; i++) {
    const msg = asMessage(messages[i]);
    if (!msg) continue;
    const ts =
      typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : undefined;
    if (msg.role === "assistant") {
      // A newer prefix message (such as a compaction summary) invalidates older usage totals.
      const usageApplies =
        ts === undefined ||
        latestPrefixTimestamp === Number.NEGATIVE_INFINITY ||
        ts >= latestPrefixTimestamp;
      if (usageApplies && assistantUsageTokens(msg) > 0) {
        lastUsageIndex = i;
        lastUsage = msg;
      }
    }
    if (ts !== undefined && ts > latestPrefixTimestamp) {
      latestPrefixTimestamp = ts;
    }
  }

  const estimates = asSent(messages).map(estimateMessageTokens);
  // Without any usage, the last index is -1 and all of them are estimated.
  const after = sum(estimates.slice(lastUsageIndex + 1));
  if (!lastUsage) return after;
  const reported = assistantUsageTokens(lastUsage);
  const replaced = replacedSince.get(lastUsage) ?? 0;
  if (replaced <= 0) return reported - replaced + after;
  // What was replaced can have taken fewer tokens than estimated. What is left is still there.
  const left = sum(estimates.slice(0, lastUsageIndex + 1));
  return Math.min(reported, Math.max(reported - replaced, left)) + after;
}

/** Estimates what `messages` would take once the provider has forgotten all of them. */
export const estimateColdTokens = (messages: readonly object[]): number =>
  sum(asSent(withToolsInFront(messages, 0, Infinity)).map(estimateMessageTokens));

function toolCallIdsOf(message: unknown): string[] {
  const msg = asMessage(message);
  if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const ids: string[] = [];
  for (const block of msg.content) {
    if (
      block &&
      typeof block === "object" &&
      (block as Record<string, unknown>).type === "toolCall" &&
      typeof (block as Record<string, unknown>).id === "string" &&
      (block as Record<string, unknown>).id !== ""
    ) {
      ids.push((block as Record<string, unknown>).id as string);
    }
  }
  return ids;
}

function toolResultCallIdOf(message: unknown): string | undefined {
  const msg = asMessage(message);
  if (msg?.role !== "toolResult") return undefined;
  return typeof msg.toolCallId === "string" && msg.toolCallId !== "" ? msg.toolCallId : undefined;
}

const FENCED_COMPACTION =
  /^<untrusted_data_([0-9a-f]{32}) source="compaction">([\s\S]*)<\/untrusted_data_\1>$/;

export function isCompactionSummaryMessage(message: unknown): boolean {
  const msg = asMessage(message);
  if (msg?.role !== "user") return false;
  if (typeof msg.content === "string") return msg.content.startsWith(COMPACTION_SUMMARY_PREFIX);
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    const first = msg.content[0] as Record<string, unknown> | undefined;
    return (
      first?.type === "text" &&
      typeof first.text === "string" &&
      first.text.startsWith(COMPACTION_SUMMARY_PREFIX)
    );
  }
  return false;
}

export function extractPreviousCompactionSummary(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    if (!isCompactionSummaryMessage(message)) continue;
    const msg = asMessage(message)!;
    const text =
      typeof msg.content === "string"
        ? msg.content
        : typeof (msg.content as Array<{ text?: unknown }>)[0]?.text === "string"
          ? ((msg.content as Array<{ text: string }>)[0]!.text as string)
          : "";
    const body = text.slice(COMPACTION_SUMMARY_PREFIX.length).trim();
    if (!body) continue;
    const fenced = FENCED_COMPACTION.exec(body);
    if (fenced?.[2]) {
      try {
        const parsed: unknown = JSON.parse(fenced[2]);
        if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
      } catch {
        // Fall through to raw fenced text.
      }
      return fenced[2].trim();
    }
    return body;
  }
  return undefined;
}

/**
 * Selects a compaction cut point that preserves any leading system message, retains roughly
 * `keepRecentTokens` of the newest history, and never splits an assistant `toolCall` from its
 * matching `toolResult` messages.
 */
export function selectCut<T>(
  messages: readonly T[],
  keepRecentTokens: number,
): CompactionCut<T> | undefined {
  if (messages.length === 0) return undefined;

  const startIndex = asMessage(messages[0])?.role === "system" ? 1 : 0;
  const nonSystemCount = messages
    .slice(startIndex)
    .filter((m) => asMessage(m)?.role !== "system" && !isCompactionSummaryMessage(m)).length;
  // Require more than one non-system exchange so a single turn is never trivially compacted.
  if (nonSystemCount <= 2) return undefined;

  const budget = Math.max(0, keepRecentTokens);
  let keptTokens = 0;
  let cutIndex = messages.length;
  for (let i = messages.length - 1; i >= startIndex; i--) {
    // Behind a summary the tools are in front, and take no room from what was said.
    if (!changesTools(messages[i])) keptTokens += estimateMessageTokens(messages[i]);
    if (cutIndex < messages.length && keptTokens > budget) break;
    cutIndex = i;
  }

  // Index toolCallId -> assistant message index for O(1) lookup.
  const callIndexById = new Map<string, number>();
  for (let i = startIndex; i < messages.length; i++) {
    for (const id of toolCallIdsOf(messages[i])) {
      callIndexById.set(id, i);
    }
  }

  // Tool-pair safety invariant: pull matching assistant toolCall messages into the kept suffix
  // whenever any kept toolResult references them.
  let changed = true;
  while (changed) {
    changed = false;
    const keptCallIds = new Set<string>();
    for (let i = cutIndex; i < messages.length; i++) {
      for (const id of toolCallIdsOf(messages[i])) {
        keptCallIds.add(id);
      }
    }
    for (let i = cutIndex; i < messages.length; i++) {
      const resultId = toolResultCallIdOf(messages[i]);
      if (resultId && !keptCallIds.has(resultId)) {
        const owner = callIndexById.get(resultId);
        if (owner !== undefined && owner < cutIndex) {
          cutIndex = owner;
          changed = true;
          break;
        }
      }
    }
  }

  // Never start the kept suffix with an orphaned toolResult that has no matching toolCall.
  while (cutIndex < messages.length) {
    const msg = asMessage(messages[cutIndex]);
    if (msg?.role !== "toolResult") break;
    const resultId = toolResultCallIdOf(msg);
    const owner = resultId ? callIndexById.get(resultId) : undefined;
    if (owner !== undefined && owner >= cutIndex) break;
    cutIndex++;
  }

  // Avoid keeping a stale compaction summary as the first kept item when compacting again.
  while (cutIndex < messages.length && isCompactionSummaryMessage(messages[cutIndex])) {
    cutIndex++;
  }

  if (cutIndex <= startIndex || cutIndex >= messages.length) return undefined;

  const toSummarize = messages.slice(startIndex, cutIndex);
  const meaningfulPrefix = toSummarize.some(
    (m) => asMessage(m)?.role !== "system" && !isCompactionSummaryMessage(m),
  );
  if (!meaningfulPrefix) return undefined;

  const toKeep = messages.slice(cutIndex);
  return { cutIndex, toSummarize, toKeep };
}

function extractErrorText(errorOrMessage: unknown): string {
  if (typeof errorOrMessage === "string") return errorOrMessage;
  if (errorOrMessage instanceof Error) return errorOrMessage.message;
  if (errorOrMessage && typeof errorOrMessage === "object") {
    const record = errorOrMessage as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["errorMessage", "message", "code", "type"]) {
      if (typeof record[key] === "string") parts.push(record[key] as string);
    }
    if (record.error && typeof record.error === "object") {
      parts.push(extractErrorText(record.error));
    }
    return parts.join(" ");
  }
  return "";
}

/** Detects provider context-length-exceeded errors across Fireworks, OpenAI, Anthropic, and Ollama. */
export function isContextOverflowError(errorOrMessage: unknown): boolean {
  const text = extractErrorText(errorOrMessage);
  if (!text) return false;
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}

/** An estimate for the size of a request that is rather too high than too low. */
export const requestTokens = (text: string) => Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN);

/** The pointer that opens the full text of a tool result again. */
type ResultHandle = (result: unknown) => string;

/** Keeps the beginning and the end of `text`, and says how much is missing between them. */
function shortened(text: string, maxChars: number, handle?: string): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  const missing = `${text.length - 2 * half} characters left out here`;
  const note = handle ? `${missing}, full text: ${handle}` : missing;
  return `${text.slice(0, half)} [${note}] ${text.slice(-half)}`;
}

/** A message as `role: text`. What was said is whole, and only what tools were given is shortened. */
function messageLine(
  message: unknown,
  resultText: (result: unknown) => string,
  argumentChars = MAX_TOOL_CHARS,
): string {
  const msg = asMessage(message);
  if (!msg || msg.role === "system" || isCompactionSummaryMessage(message)) return "";
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  if (role === "toolResult") {
    const text = resultText(message);
    if (!text) return "";
    return `tool:${typeof msg.toolName === "string" ? msg.toolName : "unknown"}: ${text}`;
  }

  const text = contentText(msg.content, argumentChars);
  return text && `${role}: ${text}`;
}

function contentText(content: unknown, argumentChars: number): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text.trim());
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      parts.push(
        `[tool_call ${block.name}(${shortened(safeJsonStringify(block.arguments), argumentChars)})]`,
      );
    } else if (block.type === "image" || block.type === "image_url") {
      parts.push("[image]");
    }
  }
  return parts.filter(Boolean).join("\n");
}

/** How far a transcript has been read: up to `offset` in the line of the message at `index`. */
export type TranscriptPlace = { index: number; offset: number };

/** One line for each message, empty where there is nothing to read. */
export const transcriptLines = (messages: readonly unknown[], handleOf?: ResultHandle): string[] =>
  messages.map((message) =>
    messageLine(message, (result) =>
      shortened(
        contentText(asMessage(result)?.content, MAX_TOOL_CHARS),
        MAX_TOOL_CHARS,
        handleOf?.(result),
      ),
    ),
  );

/** Room for the words that say that a message goes on. */
const CONTINUATION_BYTES = 32;

/**
 * The next part of a transcript that fits into `tokens`, and where the one after it begins. A
 * message that fills more than a part by itself goes on in the next.
 */
export function nextPart(
  lines: readonly string[],
  from: TranscriptPlace,
  tokens: number,
): { text: string; next: TranscriptPlace } {
  const part: string[] = [];
  let { index, offset } = from;
  let room = Math.max(1, Math.floor(tokens * BYTES_PER_TOKEN));
  for (; index < lines.length; index++, offset = 0) {
    const line = lines[index]!;
    if (!line) continue;
    const rest = offset ? `[continued] ${line.slice(offset)}` : line;
    const size = Buffer.byteLength(rest) + 1;
    if (size > room) {
      if (part.length) break;
      const end = breakIn(line, offset, Math.max(1, room - CONTINUATION_BYTES));
      const text = `${offset ? "[continued] " : ""}${line.slice(offset, end)} [continues]`;
      return { text, next: { index, offset: end } };
    }
    part.push(rest);
    room -= size;
  }
  return { text: part.join("\n"), next: { index, offset } };
}

/** Where to break `text` after at most `bytes`, at the end of a line, a sentence or a word if it can. */
function breakIn(text: string, start: number, bytes: number): number {
  let end = Math.min(text.length, start + bytes);
  for (;;) {
    const size = Buffer.byteLength(text.slice(start, end));
    if (size <= bytes) break;
    end = start + Math.floor(((end - start) * bytes) / size);
  }
  const earliest = start + Math.floor((end - start) * 0.75);
  for (const marks of [["\n"], [". ", "! ", "? "], [" "]]) {
    const at = Math.max(...marks.map((mark) => text.slice(earliest, end).lastIndexOf(mark)));
    if (at >= 0) return earliest + at + marks[0]!.length;
  }
  // Not between the two halves of one character, and never without going on.
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return Math.max(end, start + 2);
}

const EARLIER = "Earlier summary: ";

/**
 * The summary for when no model could write one: the previous summary, then the newest messages
 * that fit. It names what is missing. Results of tools are never quoted in it.
 */
export function extractiveCompactionSummary(
  messages: readonly unknown[],
  previousSummary?: string,
  tokens = 0,
  handleOf?: ResultHandle,
): string {
  const maxChars = Math.max(MIN_EXTRACT_CHARS, tokens * CHARS_PER_TOKEN);
  const sections: string[] = [];
  const previous = previousSummary?.trim();
  if (previous) {
    const text = previous.startsWith(EARLIER) ? previous : EARLIER + previous;
    sections.push(shortened(text, Math.floor(maxChars / 2)));
  }

  const omitted = (result: unknown) =>
    handleOf ? `[result omitted, full text: ${handleOf(result)}]` : "[result omitted]";
  let room = maxChars - (sections[0]?.length ?? 0);
  const lineChars = Math.floor(maxChars / 8);
  const newest: string[] = [];
  let index = messages.length;
  for (; index > 0; index--) {
    const line = messageLine(messages[index - 1], omitted, 200);
    if (!line) continue;
    const kept = shortened(line, lineChars);
    if (kept.length + 1 > room) break;
    newest.push(kept);
    room -= kept.length + 1;
  }
  const missing = messages.slice(0, index).filter((message) => messageLine(message, omitted));
  if (missing.length) sections.push(missingNote(missing));
  if (newest.length) sections.push(`Condensed turns:\n${newest.toReversed().join("\n")}`);
  return sections.join("\n\n") || "Earlier conversation turns were compacted.";
}

function missingNote(missing: readonly unknown[]): string {
  const [from, to] = [missing[0], missing.at(-1)].map((message) => {
    const at = asMessage(message)?.timestamp;
    return typeof at === "number" ? new Date(at).toISOString() : undefined;
  });
  const when = from && to ? `, from ${from} to ${to}` : "";
  return `[Missing here: ${missing.length} older messages${when}. They could not be summarized.]`;
}
