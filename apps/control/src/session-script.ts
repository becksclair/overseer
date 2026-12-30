/**
 * What a JavaScript session needs so that its scripts can use her tools: their way out of the
 * process, and how what they write is shown. `session-tools.ts` is on the other side.
 */
/* oxlint-disable unicorn/consistent-function-scoping -- `sessionWriter` is sent to the session as text, so it carries what it uses. */
import type { ContextSources } from "@overseer/protocol";

/** What a script needs to reach her tools, and what it did with them. */
export type ScriptAccess = {
  socket: string;
  key: string;
  /** Runs while a tool works or the owner decides, which is no time of the script. */
  onBusy: (listener: (busy: boolean) => void) => void;
  /** What its tools read. The session adds what earlier scripts left in its variables. */
  reads: ContextSources;
  /** The session that it runs in, for what is only known after its result. */
  session?: { readonly isAlive: boolean };
  /**
   * Waits until what it began has ended, also what that began in turn, or until the owner stops it.
   * Then its use of the tools is over. `ask` asks the session, or gives null if it is gone. `atEnd`
   * is what came with the result of a script that ran to its last line.
   */
  settled: (ask?: () => Promise<CallsLeft | null>, atEnd?: AtEnd) => Promise<void>;
};
/** The calls that a script did not wait for: those open at its end, and all from `count` on. */
export type AtEnd = { open: number[]; count: number };
export type CallsLeft = AtEnd & { isQuiet: boolean };
export const accessOf = new WeakMap<object, ScriptAccess>();

/** About as much as she needs to see how a value is built. Asking for all of it is one word. */
const GLANCE_CHARS = 6_000;
/** A text can be put together to be read, so there is more room for one. */
const TEXT_CHARS = 20_000;

/**
 * What a script writes stays in the conversation from then on, and a large value is mostly written to
 * see what it looks like. So she gets its size and first entries, or how a very long text begins and
 * ends, and all of it stays in the session. Runs in the session, so it can use nothing else.
 * `inspect` prints a value as the session does, and `inspectAll` leaves nothing out.
 */
export const sessionWriter = (
  room: number,
  roomForText: number,
  inspect: (value: unknown) => string,
  inspectAll: (value: unknown) => string,
) => {
  class Whole {
    constructor(readonly value: unknown) {}
  }
  const isPlain = (value: object) => {
    const proto = Object.getPrototypeOf(value);
    return !proto || !Object.getPrototypeOf(proto);
  };
  /** Whether JSON has all of it. It has no `undefined` or error, and nothing of a map. */
  const isData = (whole: unknown) => {
    const open = [whole];
    const seen = new Set<unknown>();
    for (const value of open) {
      if (value === null || typeof value === "string" || typeof value === "boolean") continue;
      if (typeof value === "number" && Number.isFinite(value)) continue;
      if (typeof value !== "object") return false;
      if (seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value) || isPlain(value))
        for (const one of Array.isArray(value) ? value : Object.values(value)) open.push(one);
      else if (ArrayBuffer.isView(value) || !("toJSON" in value)) return false;
    }
    return true;
  };
  const textOf = (value: unknown): string => {
    if (!isData(value)) return inspectAll(value);
    try {
      return JSON.stringify(value);
    } catch {
      // It contains itself.
      return inspectAll(value);
    }
  };
  /** The beginning and the end of a text that takes `size` characters where there is room for `left`. */
  const cut = (text: string, size: number, left: number) => {
    const fits = (Math.max(left, 40) * text.length) / size;
    // No character is cut in half.
    const start = text.slice(0, Math.ceil(fits * 0.7)).replace(/[\ud800-\udbff]$/, "");
    const end = text.slice(text.length - Math.floor(fits * 0.2)).replace(/^[\udc00-\udfff]/, "");
    return `${start} [… ${text.length - start.length - end.length} characters not shown …] ${end}`;
  };
  const glance = (value: unknown, left: number, above: readonly unknown[] = []): unknown => {
    if (value === null || (typeof value !== "object" && typeof value !== "string")) return value;
    const text = textOf(value);
    if (text.length <= Math.max(left, 40)) return value;
    if (typeof value === "string") return cut(value, text.length, left);
    if (above.includes(value)) return "[Circular]";
    // What is nested deeper than anyone builds by hand would fill the stack.
    if (above.length > 100) return cut(text, text.length, left);
    const within = [...above, value];
    if (ArrayBuffer.isView(value)) return inspect(value);
    if (Array.isArray(value)) {
      const shown = [glance(value[0], left / 2, within)];
      let free = left - textOf(shown[0]).length;
      for (const one of value.slice(1)) {
        free -= textOf(one).length + 1;
        if (free < 0) break;
        shown.push(one);
      }
      const missing = value.length - shown.length;
      return missing ? [...shown, `[… ${missing} of ${value.length} entries not shown …]`] : shown;
    }
    if (!isPlain(value)) return cut(text, text.length, left);
    // Small fields are shown whole and leave the rest of the room to the large ones.
    const entries = Object.entries(value);
    const bySize = entries
      .map(([key, one]) => ({ key, one, size: textOf(one).length }))
      .toSorted((one, other) => one.size - other.size);
    const shown = new Map<string, unknown>();
    let free = left;
    for (const [index, { key, one }] of bySize.entries()) {
      if (free < key.length + 40) continue;
      const share = Math.max(40, free / (bySize.length - index));
      shown.set(key, glance(one, share - key.length - 4, within));
      free -= key.length + 4 + textOf(shown.get(key)).length;
    }
    const missing = entries.length - shown.size;
    return Object.fromEntries([
      ...entries.flatMap(([key]) => (shown.has(key) ? [[key, shown.get(key)]] : [])),
      ...(missing ? [["…", `${missing} of ${entries.length} fields not shown`]] : []),
    ]);
  };
  /** The data in a text that is only data, and any other value as it is. */
  const dataOf = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    try {
      const data = JSON.parse(value);
      return data && typeof data === "object" ? data : value;
    } catch {
      return value;
    }
  };
  const writer = (real: { write: (value: unknown) => void }, written: unknown[]) => {
    return (value: unknown) => {
      if (value instanceof Whole)
        return real.write(typeof value.value === "string" ? value.value : textOf(value.value));
      const data = dataOf(value);
      const isText = typeof data === "string";
      const size = isText ? data.length : textOf(data).length;
      if (size <= (isText ? roomForText : room)) return real.write(value);
      const look = isText ? cut(data, size, room) : glance(data, room);
      const name = `_written[${written.push(data) - 1}]`;
      real.write(
        `[A look at a ${isText ? "text" : "value"} of ${size} characters. All of it is in ${name}, for your next script. To read it all here, write whole(${name}).]\n${typeof look === "string" ? look : textOf(look)}\n`,
      );
    };
  };
  return { Whole, writer };
};

/** Whether a session has the setup. An error that nothing caught empties one, also between scripts. */
export const IS_SET_UP = "nodeRepl.write(String(!!globalThis.__overseer));";
/** Run in each new session. A key belongs to the script that it was given to, also in a timer. */
export const SESSION_TOOLS_SETUP = `
{
  globalThis.__overseer = await (async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const { default: buffer } = await import("node:buffer");
    const { connect } = await import("node:net");
    const { setImmediate } = await import("node:timers");
    const { inspect } = await import("node:util");
    const access = new AsyncLocalStorage();
    const send = (kind, name, args) => new Promise((resolve, reject) => {
      const at = access.getStore();
      if (!at) return reject(new Error("Tools can only be used while a script runs."));
      const n = at.count;
      const request = JSON.stringify({ key: at.key, kind, name, args, n });
      at.count++;
      const socket = connect(at.socket);
      let text = "";
      socket.setEncoding("utf8");
      socket.on("error", () => reject(new Error("The connection to the tools is gone.")));
      at.open.add(n);
      // The first that comes back only says that the call has arrived.
      at.arrived = Promise.all([at.arrived, new Promise((arrived) => {
        socket.once("data", arrived);
        socket.on("close", arrived);
      })]);
      socket.on("data", (more) => { text += more; });
      socket.on("close", () => at.open.delete(n));
      socket.on("end", () => {
        at.open.delete(n);
        if (!text.trim()) return reject(new Error("This script has ended, so it can use no more tools."));
        const { value, error } = JSON.parse(text);
        if (error === undefined) resolve(value); else reject(new Error(name + ": " + error));
      });
      socket.write(request + "\\n");
    });
    const inspectAll = (value) => {
      const usual = buffer.INSPECT_MAX_BYTES;
      buffer.INSPECT_MAX_BYTES = Infinity;
      try {
        return inspect(value, { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity });
      } finally { buffer.INSPECT_MAX_BYTES = usual; }
    };
    const { Whole, writer } = (${sessionWriter.toString()})(${GLANCE_CHARS}, ${TEXT_CHARS}, inspect, inspectAll);
    let now;
    const begin = (at) => access.enterWith(now = { ...at, count: 0, open: new Set() });
    const end = () => {
      now.end ??= { open: [...now.open], count: now.count };
      // An error that nothing caught can end the session before anyone asks.
      nodeRepl.setResponseMeta({ atEnd: now.end });
    };
    const left = async (key) => {
      // A script with a mistake in its syntax never began.
      if (now?.key !== key) return { open: [], count: 0, isQuiet: true };
      end();
      await now.arrived;
      // What waited for a call goes on first, and can make the next one.
      await new Promise((done) => setImmediate(done));
      return { ...now.end, isQuiet: !now.open.size };
    };
    return { access, send, Whole, writer, begin, end, left };
  })();
  globalThis.tools = new Proxy({}, { get: (_, name) => typeof name === "string" && name !== "then" ? (args = {}) => __overseer.send("call", name, args) : undefined });
  globalThis.whole = (value) => new __overseer.Whole(value);
  globalThis._written = [];
  globalThis.nodeRepl = Object.freeze({ ...nodeRepl, write: __overseer.writer(nodeRepl, _written) });
  globalThis.api = (...names) => __overseer.send("api", "api", names);
}
`;
/** Begins on the line of the script's own first one, so that its errors name the right lines. */
export const scriptWith = ({ socket, key }: ScriptAccess, code: string) =>
  `__overseer.begin(${JSON.stringify({ socket, key })}); ${code}\n;__overseer.end();`;
/** Run after a script. Once all of its calls have arrived, it writes `CallsLeft`. */
export const callsLeft = ({ key }: ScriptAccess) =>
  `nodeRepl.write(JSON.stringify(globalThis.__overseer ? await __overseer.left(${JSON.stringify(key)}) : null));`;
