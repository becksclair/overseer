// Private synthetic guest diagnostics only. This module has no replay or tool execution path.
const rejections = [
  "transport",
  "invalid_tool",
  "missing_observation",
  "invalid_output",
  "raw_arguments",
  "pi_validation",
  "call_binding",
  "repeated_step",
  "unfinished",
  "authority",
  "host_invoke",
  "tool_result",
  "missing_tool",
  "unknown_tool",
  "missing_id",
  "malformed_id",
  "duplicate_id",
] as const;
type Rejection = (typeof rejections)[number];
type Parsed = { name: string; id: string; argumentsError: boolean };
export type DesktopAdapterRecord = (update: {
  taskOrdinal?: number;
  wireStep?: number;
  parsed?: readonly Parsed[];
  rejection?: Rejection;
}) => void;

type Call = {
  choice: number | null;
  index: number | null;
  order: number;
  name: string | null;
  id: string | null;
  arguments: string | null;
};
type Status = "unavailable" | "completed" | "failed" | "cancelled";
type ToolRow = {
  index: number;
  taskOrdinal: number | null;
  wireStep: number | null;
  parallelToolCalls: boolean | null;
  requestedToolCount?: number | null;
  status: Status;
  partial: boolean;
  overflow: boolean;
  redacted: boolean;
  count: number | null;
  calls: Call[];
  parsedCount: number | null;
  parsed: Parsed[] | null;
  rejection: Rejection | null;
};

// Bound both the in-flight fragments and the serialized file (at most 16 MiB).
// Refuse evidence beyond the limit. Never truncate a field into a plausible argument.
const maxAttempts = 1024;
const maxCalls = 64;
const maxBytes = 16384;
const indexOf = (n: unknown) =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
const record = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

// Defense in depth for synthetic inputs. Screen the combined string (including escaped
// key names), never an individual SSE fragment. Keep the original bytes or nothing.
function sensitive(value: string) {
  const decoded = value
    .replace(/\\u([0-9a-f]{4})/giu, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replaceAll("\\/", "/");
  return (
    /authorization|bearer\s|api[_ -]?key|password|passwd|passphrase|secret|credential|private[_ -]?key|cookie|token|\b(?:sk-|fw_|ghp_|xox[baprs]-)/iu.test(
      decoded,
    ) ||
    /data:|base64|https?:|image_url|screenshot|reasoning|scratchpad|<\/?(?:think|analysis)|[a-z0-9+/_-]{64}/iu.test(
      decoded,
    ) ||
    /["']?(?:image|png|thinking|analysis|prompt|instructions?|input(?:_text|_image)?|response(?:_text)?|messages?|content)["']?\s*:/iu.test(
      decoded,
    )
  );
}
function protect(row: ToolRow, value: string | null) {
  if (value !== null && sensitive(value)) {
    row.redacted = true;
    row.partial = true;
    return null;
  }
  return value;
}

function overflow(row: ToolRow) {
  row.partial = row.overflow = true;
  row.calls = [];
  row.parsed = null;
}

function adapter(row: ToolRow, save: () => void): DesktopAdapterRecord {
  return (update) => {
    for (const key of ["wireStep", "taskOrdinal"] as const) {
      const value = update[key];
      if (value === undefined) continue;
      if (indexOf(value) && (!row[key] || row[key] === value)) row[key] = value;
      else row.redacted = row.partial = true;
    }
    const reason = update.rejection;
    if (reason !== undefined) {
      if (rejections.includes(reason)) row.rejection ??= reason;
      else row.redacted = row.partial = true;
    }
    if (update.parsed !== undefined && row.parsedCount === null) {
      if (!Array.isArray(update.parsed)) row.redacted = row.partial = true;
      else {
        row.parsedCount = update.parsed.length;
        if (update.parsed.length > maxCalls) overflow(row);
        else if (!row.overflow) {
          const parsed: Parsed[] = [];
          for (const call of update.parsed) {
            if (
              typeof call?.name !== "string" ||
              typeof call.id !== "string" ||
              typeof call.argumentsError !== "boolean"
            ) {
              row.redacted = row.partial = true;
              break;
            }
            if (call.name.length > 256 || call.id.length > 256) {
              overflow(row);
              break;
            }
            const name = protect(row, call.name);
            const id = protect(row, call.id);
            if (name === null || id === null) break;
            parsed.push({ name, id, argumentsError: call.argumentsError });
          }
          if (parsed.length === row.parsedCount) row.parsed = parsed;
        }
      }
    }
    save();
  };
}

// Item IDs correlate streaming events only. The public call ID is a separate field.
// The terminal output list, including an explicit empty list, supersedes all deltas.
function responseCalls(row: ToolRow) {
  type Entry = { itemId: string; call: Call; done: boolean; hasDelta: boolean };
  const items = new Map<number, Entry>();
  let bytes = 0;
  let ambiguous = false;
  let final: Call[] | undefined;
  function bounded(value: unknown) {
    if (typeof value !== "string") return null;
    bytes += Buffer.byteLength(value);
    if (bytes > maxBytes) {
      overflow(row);
      return null;
    }
    return value;
  }
  function read(item: Record<string, unknown>, index: number, order: number): Call {
    return {
      choice: null,
      index,
      order,
      id: bounded(item.call_id),
      name: bounded(item.name),
      arguments: bounded(item.arguments),
    };
  }
  function event(type: string, e: Record<string, unknown>) {
    if (row.overflow || ambiguous) return;
    const item = record(e.item);
    const isItem = type === "response.output_item.added" || type === "response.output_item.done";
    if (
      isItem
        ? item.type !== "function_call"
        : type !== "response.function_call_arguments.delta" &&
          type !== "response.function_call_arguments.done"
    )
      return;
    const index = indexOf(e.output_index);
    const id = isItem ? item.id : e.item_id;
    if (index === null || typeof id !== "string" || !id || id.length > 256) {
      ambiguous = true;
      return;
    }
    const entry = items.get(index);
    if (entry ? entry.itemId !== id : [...items.values()].some((other) => other.itemId === id)) {
      ambiguous = true;
      return;
    }
    if (isItem) {
      if (!entry && items.size >= maxCalls) {
        overflow(row);
        return;
      }
      const done = type === "response.output_item.done";
      if (entry && (!done || entry.call.id !== item.call_id || entry.call.name !== item.name)) {
        ambiguous = true;
        return;
      }
      if (entry) bytes -= size(entry.call);
      const call = read(item, index, entry?.call.order ?? items.size);
      items.set(index, { itemId: id, call, done, hasDelta: false });
      return;
    }
    if (!entry || entry.done) {
      ambiguous = true;
      return;
    }
    if (type === "response.function_call_arguments.done") {
      bytes -= Buffer.byteLength(entry.call.arguments ?? "");
      entry.call.arguments = bounded(e.arguments);
      entry.done = true;
    } else {
      const part = bounded(e.delta);
      if (part === null) ambiguous = true;
      else {
        entry.hasDelta ||= part.length > 0;
        entry.call.arguments = (entry.call.arguments ?? "") + part;
      }
    }
  }
  function output(list: unknown) {
    if (list === undefined || row.overflow) return;
    items.clear();
    bytes = 0;
    final = [];
    ambiguous = !Array.isArray(list);
    if (!Array.isArray(list)) return;
    for (const [index, value] of list.entries()) {
      const item = record(value);
      if (item.type !== "function_call") continue;
      if (final.length >= maxCalls) {
        overflow(row);
        return;
      }
      final.push(read(item, index, final.length));
      if (row.overflow) return;
    }
  }
  function collect() {
    const calls = final ?? [];
    if (!final) {
      if (items.size === 0) ambiguous = true;
      if (!ambiguous)
        for (const { call, done, hasDelta } of items.values()) {
          // A complete response can seal matched deltas when item snapshots are omitted.
          // EOF, cancellation and errors cannot establish the end of the argument string.
          if (done || (row.status === "completed" && hasDelta)) calls.push(call);
          else ambiguous = true;
        }
    }
    if (calls.some((c) => !c.name || !c.id || c.arguments === null)) ambiguous = true;
    items.clear();
    return { calls, ambiguous };
  }
  return { event, output, collect };
}

function size(call: Call) {
  return (
    Buffer.byteLength(call.id ?? "") +
    Buffer.byteLength(call.name ?? "") +
    Buffer.byteLength(call.arguments ?? "")
  );
}

function capture(row: ToolRow) {
  const responses = responseCalls(row);
  // Mutable fragments are deliberately unreachable from any published snapshot, even
  // when another concurrent request or adapter callback publishes while this one runs.
  const calls: Call[] = [];
  let bytes = 0;
  let ambiguous = false;
  function observe(choices: unknown) {
    if (!Array.isArray(choices) || row.overflow) return;
    for (const choice of choices) {
      const delta = record(record(choice).delta);
      if (delta.tool_calls == null) continue;
      if (!Array.isArray(delta.tool_calls)) {
        ambiguous = true;
        continue;
      }
      const which = indexOf(record(choice).index ?? (choices.length === 1 ? 0 : null));
      for (const value of delta.tool_calls) {
        const tool = record(value);
        const index = indexOf(tool.index);
        if (index === null || which === null) ambiguous = true;
        let call =
          index === null || which === null
            ? undefined
            : calls.findLast((c) => c.choice === which && c.index === index);
        // Changing IDs might be fragments or separate calls reusing an index.
        // Keep both pieces, without attributing their arguments to a single call.
        if (call?.id && typeof tool.id === "string" && tool.id && tool.id !== call.id) {
          ambiguous = true;
          call = undefined;
        }
        if (!call) {
          if (calls.length >= maxCalls) {
            overflow(row);
            return;
          }
          call = {
            choice: which,
            index,
            order: calls.length,
            name: null,
            id: null,
            arguments: null,
          };
          calls.push(call);
        }
        const fn = record(tool.function);
        for (const key of ["id", "name", "arguments"] as const) {
          const part = key === "id" ? tool.id : fn[key];
          if (part == null) continue;
          if (key !== "arguments" && call[key] === part) continue;
          if (typeof part !== "string") {
            ambiguous = true;
            continue;
          }
          bytes += Buffer.byteLength(part);
          if (bytes > maxBytes) {
            overflow(row);
            return;
          }
          call[key] = (call[key] ?? "") + part;
        }
      }
    }
  }
  function finish(status: Status) {
    row.status = status;
    if (row.requestedToolCount !== undefined && !row.overflow) {
      const result = responses.collect();
      calls.push(...result.calls);
      ambiguous = result.ambiguous;
    }
    row.partial = status !== "completed" || ambiguous || row.overflow || row.redacted;
    if (!row.overflow) {
      row.count = ambiguous ? null : calls.length;
      for (const call of calls) {
        call.name = protect(row, call.name);
        call.id = protect(row, call.id);
        call.arguments = protect(row, call.arguments);
      }
      row.calls = calls.toSorted(
        (a, b) =>
          (a.choice ?? Infinity) - (b.choice ?? Infinity) ||
          (a.index ?? Infinity) - (b.index ?? Infinity),
      );
    }
    calls.length = 0;
  }
  return {
    observe,
    finish,
    overflow: () => overflow(row),
    event: responses.event,
    output: responses.output,
  };
}
export type ToolCapture = ReturnType<typeof capture>;

export function syntheticToolLog(publish: (rows: ToolRow[]) => void) {
  const rows: ToolRow[] = [];
  return (
    index: number,
    parallelToolCalls: boolean | null,
    onAttempt?: (record: DesktopAdapterRecord, index: number) => void,
    requestedToolCount?: number | null,
  ) => {
    if (index !== rows.length + 1) throw new Error("Desktop provider receipt unavailable");
    if (rows.length >= maxAttempts) {
      const last = rows.at(-1)!;
      last.overflow = last.partial = true;
      publish(rows);
      throw new Error("Desktop provider receipt unavailable");
    }
    const row: ToolRow = {
      index,
      parallelToolCalls,
      requestedToolCount,
      taskOrdinal: null,
      wireStep: null,
      status: "unavailable",
      count: null,
      calls: [],
      partial: true,
      redacted: false,
      overflow: false,
      parsedCount: null,
      parsed: null,
      rejection: null,
    };
    const save = () => {
      if (Buffer.byteLength(JSON.stringify(row)) >= maxBytes) overflow(row);
      publish(rows);
    };
    rows.push(row);
    save();
    onAttempt?.(adapter(row, save), index);
    const native = capture(row);
    return {
      observe: native.observe,
      event: native.event,
      output: native.output,
      overflow: native.overflow,
      finish(status: Status) {
        native.finish(status);
        save();
      },
    };
  };
}
