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
/** Also report what was still waiting at the latest check, distinct from the last line. */
export type CallsLeft = AtEnd & { waiting: number[] };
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

/** What did not come back into a new session, and `about`, which was saved with it. */
export type Restored = { lost: { name: string; why: string }[]; about: unknown };
/** A variable, or with `at` one of the large values that she wrote. */
type Named = { name: string; at?: number; property: PropertyDescriptor };

/**
 * Saves the variables of a session with Node's own copy of data, and puts them into a new one. Only a
 * value that comes back exactly is saved. Any other one is left out as a whole and named, so that
 * nothing comes back that looks complete and is not. Runs in the session, so it can use nothing else.
 */
export const sessionKeeper = ({ v8, fs, types, inspect, Buffer }: any) => {
  // A look at a global takes long in a session, and these are asked for each value.
  const { getPrototypeOf, getOwnPropertyDescriptor, isExtensible } = Object;
  const { ownKeys } = Reflect;
  const { isArray } = Array;
  const { isView } = ArrayBuffer;
  const ERRORS = /^(Eval|Range|Reference|Syntax|Type|URI)?Error$/;
  const constructorOf = (proto: object | null) => {
    if (!proto || types.isProxy(proto)) return undefined;
    const make = getOwnPropertyDescriptor(proto, "constructor")?.value;
    return typeof make === "function" ? make : undefined;
  };
  /** The built-in kind that a value is made by, whichever part of the process that is from. */
  const makers = () => {
    const known = new Map<object | null, string | undefined>();
    return (value: object) => {
      const proto = getPrototypeOf(value);
      if (known.has(proto)) return known.get(proto);
      const make = constructorOf(proto);
      const isBuiltIn =
        make && /\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(make));
      const maker = make && (make === Buffer || isBuiltIn) ? (make.name as string) : undefined;
      known.set(proto, maker);
      return maker;
    };
  };
  const isCopied = (value: any, maker: string | undefined) => {
    if (maker === undefined) return !getPrototypeOf(value) && !types.isExternal(value);
    if (maker === "Object") return !isArray(value) && !types.isArgumentsObject(value);
    if (maker === "Array") return isArray(value);
    if (maker === "Map") return types.isMap(value);
    if (maker === "Set") return types.isSet(value);
    if (maker === "Date") return types.isDate(value);
    if (maker === "RegExp") return types.isRegExp(value);
    if (maker === "ArrayBuffer") return types.isArrayBuffer(value) && !value.resizable;
    if (maker === "Buffer") return types.isUint8Array(value);
    if (types.isTypedArray(value)) return value[Symbol.toStringTag] === maker;
    return ERRORS.test(maker) && types.isNativeError(value);
  };
  /** What a copy of its properties would not have. */
  const oddProperty = (value: any, maker: string | undefined) => {
    if (!isExtensible(value)) return "a frozen or sealed object";
    const keys = ownKeys(value);
    const canHaveSome = !maker || maker === "Object" || maker === "Array";
    if (isArray(value) && keys.at(-1) !== "length") return "a list with names in it";
    for (const key of keys) {
      const as = getOwnPropertyDescriptor(value, key)!;
      const isPlain = as.enumerable && as.writable && as.configurable && typeof key === "string";
      if (isPlain && canHaveSome) continue;
      if (maker === "Array" && key === "length" && as.writable) continue;
      if (maker === "RegExp" && key === "lastIndex" && as.writable && as.value === 0) continue;
      if (types.isNativeError(value) && !as.enumerable)
        if (key === "stack" || (key === "message" && typeof as.value === "string")) continue;
      if (as.get || as.set) return `a getter or setter, ${String(key)}`;
      return `a property that is no plain data, ${String(key)}`;
    }
    return undefined;
  };
  /** Bytes come back as their own, so nothing else may be a view of the same ones. */
  const oddBytes = (value: any, maker: string, inUse: Map<object, Map<object, number[]>>) => {
    const isPart = isView(value);
    const buffer = isPart ? value.buffer : value;
    if (isPart) {
      // Listing the properties would list every byte.
      const look = (one: unknown) =>
        inspect(one, { showHidden: true, customInspect: false, maxArrayLength: 0, depth: 0 });
      if (!isExtensible(value) || look(value) !== look((value as any).subarray()))
        return "bytes with properties of their own";
      const isWhole = value.byteLength === buffer.byteLength;
      if (!types.isArrayBuffer(buffer) || buffer.resizable || (maker !== "Buffer" && !isWhole))
        return "a view of a part of other bytes";
    }
    const start = isPart ? value.byteOffset : 0;
    const end = start + value.byteLength;
    const others = inUse.get(buffer) ?? new Map<object, number[]>();
    for (const [from, to] of others.values())
      if (start < to! && from! < end) return "bytes that another value shares";
    inUse.set(buffer, others.set(value, [start, end]));
    return undefined;
  };
  /** Goes through all that is in it. Without recursion, as data can be nested deeply. */
  const visit = (
    whole: unknown,
    look: (value: any, path: string) => boolean,
    seen = new Set<unknown>(),
  ) => {
    const open: [unknown, string][] = [[whole, ""]];
    const add = (value: unknown, path: string) => {
      const holds = (value && typeof value === "object") || typeof value === "function";
      if (holds || typeof value === "symbol") open.push([value, path]);
    };
    for (let next; (next = open.pop());) {
      const [value, path] = next as [any, string];
      if (seen.has(value)) continue;
      seen.add(value);
      if (!look(value, path)) return;
      if (isView(value)) continue;
      if (types.isMap(value))
        for (const [key, one] of value) {
          add(key, `${path}[a key]`);
          add(one, `${path}[a value]`);
        }
      else if (types.isSet(value)) for (const one of value) add(one, `${path}[a value]`);
      else if (isArray(value)) value.forEach((one, index) => add(one, `${path}[${index}]`));
      else for (const key of Object.keys(value)) add(value[key], `${path}.${key}`);
    }
  };
  /** Sorts out what can be saved. `failed` are those that Node could not copy after all. */
  const sort = (values: readonly Named[], failed: ReadonlyMap<string, string>) => {
    const kept: { name: string; at?: number; value: unknown }[] = [];
    const lost: Restored["lost"] = [];
    /** Those without a prototype, as a copy gets one. */
    const bare: object[] = [];
    const seen = new Set<unknown>();
    const inUse = new Map<object, Map<object, number[]>>();
    const makerOf = makers();
    const obstacle = (value: any) => {
      if (typeof value === "function") return "a function";
      if (typeof value === "symbol") return "a symbol";
      if (types.isPromise(value)) return "a promise";
      if (types.isModuleNamespaceObject(value)) return "an imported module";
      if (types.isProxy(value)) return "a proxy";
      const maker = makerOf(value);
      if (!isCopied(value, maker))
        return `an object of the kind ${constructorOf(getPrototypeOf(value))?.name || "unknown"}`;
      const isBytes = isView(value) || types.isArrayBuffer(value);
      const odd = isView(value) ? undefined : oddProperty(value, maker);
      return odd ?? (isBytes ? oddBytes(value, maker!, inUse) : undefined);
    };
    for (const { name, at, property } of values) {
      let why =
        failed.get(name) ?? (property.get || property.set ? "a getter or setter" : undefined);
      const { value } = property;
      const own: object[] = [];
      const holds = (value && typeof value === "object") || typeof value === "function";
      if (!why && (holds || typeof value === "symbol"))
        visit(
          value,
          (one, path) => {
            own.push(one);
            const found = obstacle(one);
            if (found) why = path ? `${found}, in ${name}${path}` : found;
            return !found;
          },
          seen,
        );
      if (why) {
        lost.push({ name, why });
        // Another variable can hold the same and be whole.
        for (const one of own) {
          seen.delete(one);
          if (isView(one)) inUse.get(one.buffer)?.delete(one);
          else inUse.get(one)?.delete(one);
        }
        continue;
      }
      kept.push({ name, value, ...(at !== undefined && { at }) });
      for (const one of own) if (!getPrototypeOf(one)) bare.push(one);
    }
    return { kept, lost, bare };
  };
  /** Gives bytes a place of their own. They would be a part of the whole file otherwise. */
  class Copy extends v8.DefaultDeserializer {
    ["_readHostObject"]() {
      const part = super["_readHostObject"]();
      return Buffer.isBuffer(part) ? Buffer.from(part) : new part.constructor(part);
    }
  }
  return {
    save(file: string, values: readonly Named[], about: unknown) {
      const failed = new Map<string, string>();
      const copy = () => v8.serialize({ ...sort(values, failed), about });
      let data;
      try {
        data = copy();
      } catch {
        // One by one it shows which of them it is.
        for (const { name, value } of sort(values, failed).kept)
          try {
            v8.serialize(value);
          } catch (error) {
            failed.set(name, String(error));
          }
        data = copy();
      }
      const part = `${file}.part`;
      fs.writeFileSync(part, data, { mode: 0o600 });
      fs.renameSync(part, file);
    },
    restore(file: string) {
      const data = new (Copy as any)(fs.readFileSync(file));
      data.readHeader();
      const { kept, lost, bare, about } = data.readValue();
      const isBare = new Set(bare);
      const makerOf = makers();
      // The copy is made outside of the session, where `Array` and the like are others than in it.
      visit(kept, (value) => {
        if (isView(value)) return true;
        const own = (globalThis as any)[makerOf(value)!];
        Object.setPrototypeOf(value, isBare.has(value) ? null : own.prototype);
        return true;
      });
      return { kept, lost, about } as Restored & {
        kept: { name: string; at?: number; value: any }[];
      };
    },
  };
};

/** Whether a session has the setup. An error that nothing caught empties one, also between scripts. */
export const IS_SET_UP = "nodeRepl.write(String(!!globalThis.__overseer));";
/** Run in each new session. A key belongs to the script that it was given to, also in a timer. */
export const SESSION_TOOLS_SETUP = `
var __declared;
{
  globalThis.__overseer = await (async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const { default: buffer } = await import("node:buffer");
    const { connect } = await import("node:net");
    const { setImmediate } = await import("node:timers");
    const { inspect, types } = await import("node:util");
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
    const keeper = (${sessionKeeper.toString()})({
      v8: await import("node:v8"), fs: await import("node:fs"), types, inspect, Buffer: buffer.Buffer,
    });
    const show = nodeRepl.write.bind(nodeRepl);
    const written = [];
    /** Where those of the last script begin. Only these are saved, so that they do not add up. */
    let recent = 0;
    let now;
    const begin = (at) => {
      recent = written.length;
      access.enterWith(now = { ...at, count: 0, open: new Set() });
    };
    const end = () => {
      now.end ??= { open: [...now.open], count: now.count };
      // An error that nothing caught can end the session before anyone asks.
      nodeRepl.setResponseMeta({ atEnd: now.end });
    };
    const left = async (key) => {
      // A script with a mistake in its syntax never began.
      if (now?.key !== key) return { open: [], count: 0, waiting: [] };
      end();
      await now.arrived;
      // What waited for a call goes on first, and can make the next one.
      await new Promise((done) => setImmediate(done));
      return { ...now.end, waiting: [...now.open] };
    };
    const save = (file, about) => {
      const all = Object.getOwnPropertyDescriptors(globalThis);
      // The session itself reads what she declares through a getter, always the same one.
      const declared = String(all.__declared.get);
      const values = Object.keys(all)
        .filter((name) => {
          const own = __overseer.own[name];
          if (own?.get) return all[name].get && all[name].get !== own.get;
          return !own || all[name].get || !Object.is(own.value, all[name].value);
        })
        .map((name) => {
          const isDeclared = String(all[name].get) === declared;
          return { name, property: isDeclared ? { value: globalThis[name] } : all[name] };
        });
      written.forEach((value, at) => {
        if (at >= recent) values.push({ name: "_written[" + at + "]", at, property: { value } });
      });
      const older = written.some((_, at) => at < recent) ? recent : 0;
      keeper.save(file, values, { about, count: written.length, older });
    };
    const restore = (file) => {
      const { kept, lost, about: { about, count, older } } = keeper.restore(file);
      written.length = count;
      for (const { name, at, value } of kept)
        if (at === undefined) globalThis[name] = value; else written[at] = value;
      if (older) lost.push({ name: "_written", why: "what scripts before the last one wrote, below " + older });
      show(JSON.stringify({ lost, about }));
    };
    return { access, send, Whole, writer: writer(nodeRepl, written), written, begin, end, left, save, restore };
  })();
  globalThis.tools = new Proxy({}, { get: (_, name) => typeof name === "string" && name !== "then" ? (args = {}) => __overseer.send("call", name, args) : undefined });
  globalThis.whole = (value) => new __overseer.Whole(value);
  globalThis._written = __overseer.written;
  globalThis.nodeRepl = Object.freeze({ ...nodeRepl, write: __overseer.writer });
  globalThis.api = (...names) => __overseer.send("api", "api", names);
  __overseer.own = Object.getOwnPropertyDescriptors(globalThis);
}
`;
/** Begins on the line of the script's own first one, so that its errors name the right lines. */
export const scriptWith = ({ socket, key }: ScriptAccess, code: string) =>
  `__overseer.begin(${JSON.stringify({ socket, key })}); ${code}\n;__overseer.end();`;
/** Run after a script. Once all of its calls have arrived, it writes `CallsLeft`. */
export const callsLeft = ({ key }: ScriptAccess) =>
  `nodeRepl.write(JSON.stringify(globalThis.__overseer ? await __overseer.left(${JSON.stringify(key)}) : null));`;
/** Keeps the variables in a file, and brings them back from it into a new session. */
export const saveScript = (file: string, about: unknown) =>
  `__overseer.save(${JSON.stringify(file)}, ${JSON.stringify(about)});`;
export const restoreScript = (file: string) => `__overseer.restore(${JSON.stringify(file)});`;
