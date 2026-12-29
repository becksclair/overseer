import type { OperatorToolBinding } from "@overseer/operator-contract";

type Schema = OperatorToolBinding["tools"][number]["inputSchema"];
type Node = Record<string, unknown>;

/** Zod writes out what these formats mean as patterns of up to 400 characters. */
const KNOWN_FORMATS: ReadonlySet<unknown> = new Set(["date-time", "date", "time", "uuid"]);
/** Below this, a reference to a definition takes about as much room as the definition. */
const WORTH_A_REFERENCE = 120;
const DEFINITIONS = "#/$defs/";

/**
 * What a model is told of a tool's arguments. It is part of every request, so a part that comes
 * more than once is written once, and nothing is said that a format or a type says already.
 * The tool still checks the arguments with its whole schema.
 */
export function toolParameters(schema: Schema): Node {
  const raw = schema.toJSONSchema({ io: "input", reused: "ref" }) as Node;
  const { $schema: _, $defs = {}, ...root } = mapped(raw, withoutNoise);
  const definitions = $defs as Record<string, Node>;

  // Zod also makes a definition of what comes once and can be left out, so the uses are counted.
  const uses = new Map<string, number>();
  const count = (node: Node) =>
    mapped(node, (part) => {
      const name = referred(part);
      if (name === undefined || !definitions[name]) return part;
      uses.set(name, (uses.get(name) ?? 0) + 1);
      if (uses.get(name) === 1) count(definitions[name]);
      return part;
    });
  count(root);

  const kept: Record<string, Node> = {};
  const open = new Set<string>();
  const settled = (node: Node): Node =>
    mapped(node, (part) => {
      const name = referred(part);
      const definition = name === undefined ? undefined : definitions[name];
      if (name === undefined || !definition || kept[name]) return part;
      if (open.has(name)) {
        // It contains itself, so it can only be referred to.
        uses.set(name, Infinity);
        return part;
      }
      open.add(name);
      const full = settled(definition);
      open.delete(name);
      const times = uses.get(name)!;
      const isWorthIt = times > 1 && JSON.stringify(full).length >= WORTH_A_REFERENCE;
      if (times === Infinity || isWorthIt) {
        kept[name] = full;
        return part;
      }
      const { $ref: _ref, ...said } = part;
      return { ...full, ...said };
    });
  const parameters = settled(root);
  return Object.keys(kept).length ? { ...parameters, $defs: kept } : parameters;
}

const referred = ({ $ref }: Node) =>
  typeof $ref === "string" && $ref.startsWith(DEFINITIONS)
    ? $ref.slice(DEFINITIONS.length)
    : undefined;

function withoutNoise(node: Node): Node {
  const { pattern, maximum, propertyNames, ...rest } = node;
  return {
    ...rest,
    ...(pattern !== undefined && !KNOWN_FORMATS.has(node.format) && { pattern }),
    ...(maximum !== undefined && maximum !== Number.MAX_SAFE_INTEGER && { maximum }),
    ...(propertyNames !== undefined && !isAnyString(propertyNames) && { propertyNames }),
  };
}

const isAnyString = (names: unknown) => JSON.stringify(names) === '{"type":"string"}';

/** Changes each schema in `node`, from the outside in. Values that a call can have are no schemas. */
function mapped(node: Node, change: (node: Node) => Node): Node {
  const of = (part: unknown): unknown =>
    Array.isArray(part)
      ? part.map(of)
      : typeof part === "object" && part !== null
        ? mapped(part as Node, change)
        : part;
  return Object.fromEntries(
    Object.entries(change(node)).map(([key, part]) => {
      if (["enum", "const", "default", "examples"].includes(key)) return [key, part];
      // The names below these are the tool's own, or Zod's, whatever they mean in a schema.
      if (key === "properties" || key === "$defs")
        return [key, Object.fromEntries(Object.entries(part as Node).map(([n, p]) => [n, of(p)]))];
      return [key, of(part)];
    }),
  );
}
