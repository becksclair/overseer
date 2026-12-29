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
 * It is only for reading: arguments are checked and converted with the whole schema, see `sentAs`.
 */
export function toolParameters(schema: Schema): Node {
  const raw = schema.toJSONSchema({ io: "input", reused: "ref" }) as Node;
  const { $schema: _, $defs = {}, ...root } = mapped(raw, withoutNoise);
  const definitions = new Map<string | undefined, Node>(
    Object.entries($defs as Record<string, Node>),
  );

  // Zod also makes a definition of what comes once and can be left out, so the uses are counted.
  const uses = new Map<string, number>();
  const count = (node: Node) =>
    mapped(node, (part) => {
      const name = referred(part);
      const definition = definitions.get(name);
      if (name === undefined || !definition) return part;
      uses.set(name, (uses.get(name) ?? 0) + 1);
      if (uses.get(name) === 1) count(definition);
      return part;
    });
  count(root);

  const kept = new Map<string, Node>();
  const open = new Set<string>();
  const settled = (node: Node): Node =>
    mapped(node, (part) => {
      const name = referred(part);
      const definition = definitions.get(name);
      if (name === undefined || !definition || kept.has(name)) return part;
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
        kept.set(name, full);
        return part;
      }
      const { $ref: _ref, ...said } = part;
      return { ...full, ...said };
    });
  const parameters = settled(root);
  const sent = kept.size ? { ...parameters, $defs: Object.fromEntries(kept) } : parameters;
  if (isComplete(sent)) return sent;
  // It refers to a place that is no longer there, such as a field inside a definition.
  const { $schema: _schema, ...whole } = schema.toJSONSchema({ io: "input" });
  return whole;
}

/** Whether everything that a schema refers to is in it. */
function isComplete(schema: Node): boolean {
  let complete = true;
  mapped(schema, (part) => {
    if (typeof part.$ref === "string") {
      const [start, ...path] = part.$ref.split("/").map(unescaped);
      const target = path.reduce<unknown>(
        (node, key) => (Object.hasOwn(Object(node), key) ? (node as Node)[key] : undefined),
        schema,
      );
      complete &&= start === "#" && target !== undefined;
    }
    return part;
  });
  return complete;
}

/**
 * `parameters`, of which a model is told what `sent` says. Pi converts arguments to the parameters
 * that a tool has, and what looks redundant decides how: without the limit of an integer a long
 * number in a string is rounded, and a null for an optional field becomes 0 behind a reference.
 * Pi declares a tool with what its parameters are as JSON.
 */
export const sentAs = (parameters: Node, sent: Node): Node =>
  Object.defineProperty(parameters, "toJSON", { value: () => sent });

/** The name of the definition that a schema refers to, or nothing. A plugin can use any name. */
const referred = ({ $ref }: Node) =>
  typeof $ref === "string" && $ref.startsWith(DEFINITIONS)
    ? unescaped($ref.slice(DEFINITIONS.length))
    : undefined;

const unescaped = (name: string) => name.replaceAll("~1", "/").replaceAll("~0", "~");

function withoutNoise(node: Node): Node {
  const { pattern, minLength, minimum, maximum, propertyNames, ...rest } = node;
  return {
    ...rest,
    ...(pattern !== undefined && !KNOWN_FORMATS.has(node.format) && { pattern }),
    ...(minimum !== undefined && minimum !== Number.MIN_SAFE_INTEGER && { minimum }),
    // That a text is not empty goes without saying.
    ...(minLength !== undefined && minLength !== 1 && { minLength }),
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
      if (
        ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"].includes(
          key,
        )
      )
        return [key, Object.fromEntries(Object.entries(part as Node).map(([n, p]) => [n, of(p)]))];
      return [key, of(part)];
    }),
  );
}
