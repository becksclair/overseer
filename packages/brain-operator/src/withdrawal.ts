import { formatMessagesForCompaction, type CompactionRecordPayload } from "./compaction.ts";

/** Stands where something was removed. It names neither the source nor what was there. */
export const WITHDRAWN_NOTE =
  "[Removed. It came from another session, which does not share it any more.]";
const PROVIDER_ERROR = "The provider returned an error";

/**
 * Pi leaves out the provider's item IDs when it replays an answer of another model. OpenAI refuses
 * such an ID without the reasoning that belonged to it, so an answer that lost it gets this model.
 */
const WITHOUT_REASONING = "reasoning-removed";

type Block = { type: string; text?: string; id?: string } & Record<string, unknown>;
type Message = {
  role: string;
  content: string | Block[];
  toolCallId?: string;
  model?: string;
  errorMessage?: string;
};

export type Withdrawal = {
  /** Tool calls that answered with something of the source. */
  opened: ReadonlySet<string>;
  /** Commands whose prompt listed something of it. */
  listed: ReadonlySet<string>;
};

const isBlocks = (content: Message["content"]): content is Block[] => Array.isArray(content);

/** Keeps the fence, whose label still says what later answers of the thread may do. */
function emptied(text: string): string {
  const fenced = /^(<(untrusted_data_[0-9a-f]{32}) source="[a-z0-9_-]+">)[\s\S]*<\/\2>$/.exec(text);
  return fenced ? `${fenced[1]}${JSON.stringify(WITHDRAWN_NOTE)}</${fenced[2]}>` : WITHDRAWN_NOTE;
}

/** Empties the result of a tool call in place. The call keeps its answer, as providers require. */
export function withdrawResult(message: object): void {
  const result = message as Message;
  const first = isBlocks(result.content) ? result.content[0]?.text : result.content;
  result.content = [{ type: "text", text: emptied(first ?? "") }];
}

/**
 * Takes what a thread read of another session out of its records, and what may repeat it: the
 * arguments and results of its later tool calls, what the daemon added to its later prompts, its
 * reasoning, and the summaries written from any of that. Nothing can tell which of those drew on
 * it, so all of them go.
 *
 * What the assistant said belongs to the thread, like the words of the owner, and stays. So do the
 * events, which hold only what the owner was shown.
 *
 * Returns the payloads that changed, and the calls whose result is still to come and must be
 * emptied as well.
 */
export function withdrawFromRecords(
  records: readonly { kind: string; payload: string }[],
  { opened, listed }: Withdrawal,
): { changed: Map<number, string>; unanswered: string[] } {
  const changed = new Map<number, string>();
  /** The blocks of a prompt that the daemon added, where they have to go. */
  const added = new Map<string, readonly number[]>();
  const derived = new Set<string>();
  const messages: Message[] = [];
  let hasOpened = false;
  let hasListed = false;
  let firstChanged = Infinity;
  let kept = 2;
  let summary: string | undefined;

  const clean = (message: Message, commandId?: string): Message => {
    const { content } = message;
    if (!isBlocks(content)) return message;
    switch (message.role) {
      case "user": {
        const blocks = commandId === undefined ? undefined : added.get(commandId);
        if (!blocks) return message;
        const text = WITHDRAWN_NOTE;
        return {
          ...message,
          content: content.map((block, i) => (blocks.includes(i) ? { type: "text", text } : block)),
        };
      }
      case "assistant": {
        const mayRepeat = hasOpened || hasListed;
        const blocks = content.flatMap((block): Block[] => {
          if (block.type === "toolCall") {
            if (hasOpened) derived.add(block.id!);
            const { thoughtSignature: _, ...call } = block;
            return [hasOpened || opened.has(block.id!) ? { ...call, arguments: {} } : block];
          }
          if (!mayRepeat) return [block];
          if (block.type !== "text") return [];
          const { textSignature: _, ...text } = block;
          return [text];
        });
        return {
          ...message,
          content: blocks,
          ...(mayRepeat && {
            model: WITHOUT_REASONING,
            ...(message.errorMessage && { errorMessage: PROVIDER_ERROR }),
          }),
        };
      }
      case "toolResult": {
        const id = message.toolCallId!;
        const isOpened = opened.has(id);
        if (isOpened) hasOpened = true;
        if (!isOpened && !derived.has(id)) return message;
        derived.delete(id);
        const result = { ...message };
        withdrawResult(result);
        return result;
      }
      default:
        return message;
    }
  };
  /** Adds a message to the context and returns it as it may stay. */
  const take = (message: Message, commandId?: string): Message => {
    const cleaned = clean(message, commandId);
    messages.push(cleaned);
    if (JSON.stringify(cleaned) !== JSON.stringify(message))
      firstChanged = Math.min(firstChanged, messages.length);
    return cleaned;
  };

  records.forEach(({ kind, payload }, index) => {
    const record = JSON.parse(payload) as Record<string, unknown>;
    let next = record;
    switch (kind) {
      case "admission": {
        const commandId = record.commandId as string;
        if (listed.has(commandId)) hasListed = true;
        if (hasOpened || listed.has(commandId))
          added.set(commandId, (record.added as number[] | undefined) ?? []);
        if (record.message)
          next = { ...record, message: clean(record.message as Message, commandId) };
        break;
      }
      case "message":
        next = {
          ...record,
          message: take(record.message as Message, record.commandId as string | undefined),
        };
        break;
      case "interrupted":
        next = {
          ...record,
          messages: ((record.messages ?? []) as { commandId: string; message: Message }[]).map(
            ({ commandId, message }) => ({ commandId, message: take(message, commandId) }),
          ),
        };
        break;
      case "compaction": {
        const compaction = record as unknown as CompactionRecordPayload;
        const until = compaction.firstKeptSequence;
        if (firstChanged < until) {
          // Written again without the model, from the words alone. They fit where results may not.
          const words = messages.slice(kept - 1, until - 1).filter((m) => m.role !== "toolResult");
          next = {
            ...record,
            summary: [summary, formatMessagesForCompaction(words)].filter(Boolean).join("\n\n"),
          };
        }
        summary = next.summary as string;
        kept = until;
        break;
      }
    }
    const written = JSON.stringify(next);
    if (written !== JSON.stringify(record)) changed.set(index, written);
  });
  return { changed, unanswered: [...derived] };
}
