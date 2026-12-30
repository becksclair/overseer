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
};
export const accessOf = new WeakMap<object, ScriptAccess>();

/** About as much as she needs to see how a value is built. Asking for all of it is one word. */
const GLANCE_CHARS = 6_000;
/** A text can be put together to be read, so there is more room for one. */
const TEXT_CHARS = 20_000;

/**
 * What a script writes stays in the conversation from then on, and a large value is mostly written to
 * see what it looks like. So she gets its size and first entries, or how a very long text begins and
 * ends, and all of it stays in the session. Runs in the session, so it can use nothing else.
 */
export const sessionWriter = (room: number, roomForText: number) => {
  class Whole {
    constructor(readonly value: unknown) {}
  }
  const sizeOf = (value: unknown) => JSON.stringify(value)?.length ?? 0;
  const glance = (value: unknown, left: number): unknown => {
    if (sizeOf(value) <= left) return value;
    if (typeof value === "string") {
      const start = value.slice(0, Math.ceil(left * 0.7));
      const end = value.slice(value.length - Math.floor(left * 0.2));
      return `${start} [… ${value.length - start.length - end.length} characters not shown …] ${end}`;
    }
    if (Array.isArray(value)) {
      const shown = [glance(value[0], left / 2)];
      let free = left - sizeOf(shown[0]);
      for (const one of value.slice(1)) {
        free -= sizeOf(one);
        if (free < 0) break;
        shown.push(one);
      }
      return [
        ...shown,
        `[… ${value.length - shown.length} of ${value.length} entries not shown …]`,
      ];
    }
    // Small fields are shown whole and leave the rest of the room to the large ones.
    const entries = Object.entries(value as object);
    const bySize = entries.toSorted(([, one], [, other]) => sizeOf(one) - sizeOf(other));
    const shown = new Map<string, unknown>();
    let free = left;
    for (const [index, [key, one]] of bySize.entries()) {
      const share = free / (bySize.length - index);
      if (share < 40) break;
      shown.set(key, glance(one, share));
      free -= key.length + sizeOf(shown.get(key));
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
        return real.write(
          typeof value.value === "string" ? value.value : JSON.stringify(value.value),
        );
      const data = dataOf(value);
      const isText = typeof data === "string";
      let size = 0;
      try {
        size = isText ? data.length : sizeOf(data);
      } catch {
        // It cannot be written as JSON, such as one that contains itself.
      }
      if (size <= (isText ? roomForText : room)) return real.write(value);
      const name = `_written[${written.push(data) - 1}]`;
      real.write(
        `[A look at a ${isText ? "text" : "value"} of ${size} characters. All of it is in ${name}, for your next script. To read it all here, write whole(${name}).]\n${isText ? glance(data, room) : JSON.stringify(glance(data, room))}\n`,
      );
    };
  };
  return { Whole, writer };
};

/** Run once in each new session. A key belongs to the script that it was given to, also in a timer. */
export const SESSION_TOOLS_SETUP = `
var __overseer = await (async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const { connect } = await import("node:net");
  const access = new AsyncLocalStorage();
  const send = (kind, name, args) => new Promise((resolve, reject) => {
    const at = access.getStore();
    if (!at) return reject(new Error("Tools can only be used while a script runs."));
    const socket = connect(at.socket);
    let text = "";
    socket.setEncoding("utf8");
    socket.on("error", () => reject(new Error("The connection to the tools is gone.")));
    socket.on("data", (more) => { text += more; });
    socket.on("end", () => {
      if (!text) return reject(new Error("This script has ended, so it can use no more tools."));
      const { value, error } = JSON.parse(text);
      if (error === undefined) resolve(value); else reject(new Error(name + ": " + error));
    });
    socket.write(JSON.stringify({ key: at.key, kind, name, args }) + "\\n");
  });
  const { Whole, writer } = (${sessionWriter.toString()})(${GLANCE_CHARS}, ${TEXT_CHARS});
  return { access, send, Whole, writer };
})();
var tools = new Proxy({}, { get: (_, name) => typeof name === "string" && name !== "then" ? (args = {}) => __overseer.send("call", name, args) : undefined });
var whole = (value) => new __overseer.Whole(value);
var _written = [];
globalThis.nodeRepl = Object.freeze({ ...nodeRepl, write: __overseer.writer(nodeRepl, _written) });
var api = (...names) => __overseer.send("api", "api", names);
`;
/** On the line of the script's own first one, so that its errors name the right lines. */
export const beginScript = ({ socket, key }: ScriptAccess) =>
  `__overseer.access.enterWith(${JSON.stringify({ socket, key })}); `;
