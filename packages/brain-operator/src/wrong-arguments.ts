import type { OperatorToolBinding } from "@overseer/operator-contract";

type Schema = OperatorToolBinding["tools"][number]["inputSchema"];

/** One call that does not fit its tool. Every name and text here comes from the tool's schema. */
export type WrongArguments = { tool: string; arguments: string[]; expected: string };

type Node = {
  properties?: Record<string, Node>;
  items?: Node;
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
};

/**
 * Says what a tool expects, in the words of its own schema. A value the model sent stays out, and
 * so does any field name it made up, because either can quote the screen.
 */
export function wrongArguments(
  tool: string,
  schema: Schema,
  sent: { arguments: unknown; argumentsError?: unknown },
): WrongArguments | undefined {
  if (sent.argumentsError)
    return { tool, arguments: [], expected: `${tool}: send one valid JSON object.` };
  const { error } = schema.safeParse(sent.arguments);
  if (!error) return;
  const root = schema.toJSONSchema({ io: "input", unrepresentable: "any" }) as Node;
  const names = new Set<string>();
  const lines = error.issues.map((issue) => {
    const { path, node } = known(root, issue.path);
    if (path) names.add(path);
    const label = path ? `${path}: ` : "";
    return issue.code === "unrecognized_keys"
      ? `${label}takes only ${fields(node).join(", ") || "no arguments"}.`
      : `${label}${issue.message.replace(/\.?$/u, ".")}`;
  });
  return {
    tool,
    arguments: [...names],
    expected: `${tool}: ${[...new Set(lines)].join(" ")}`,
  };
}

/** As much of the path as the schema itself names. */
function known(root: Node, path: readonly PropertyKey[]) {
  let node = root;
  const parts: PropertyKey[] = [];
  for (const part of path) {
    const next = forms(node)
      .map((form) =>
        typeof part === "number"
          ? form.items
          : Object.hasOwn(form.properties ?? {}, part)
            ? form.properties![String(part)]
            : undefined,
      )
      .find((found) => found);
    if (!next) break;
    node = next;
    parts.push(part);
  }
  return { path: parts.join("."), node };
}

const fields = (node: Node) => [
  ...new Set(forms(node).flatMap(({ properties }) => Object.keys(properties ?? {}))),
];

/** An optional or nullable object is a choice between forms. */
function forms(node: Node): Node[] {
  return [
    node,
    ...[...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])].flatMap(forms),
  ];
}
