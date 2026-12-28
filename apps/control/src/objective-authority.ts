import type { OperatorToolBinding } from "@overseer/operator-contract";

/**
 * What a tool does, as the host that offers it knows. `other` is anything that changes something or
 * reaches anyone else.
 */
export type ObjectiveToolEffect = "read" | "write-to-owner" | "purchase" | "other";

export type ObjectiveToolOffer = {
  binding: OperatorToolBinding;
  /** Never from what a connected service says of itself. Undefined for a tool nobody has judged. */
  effectOf: (tool: string, objective?: { id: string }) => ObjectiveToolEffect | undefined;
};

export type ObjectiveTools = Pick<OperatorToolBinding, "tools" | "invoke">;

/**
 * The tools of a run that works alone. An objective grants nothing, so it can read, look things up
 * and write to the owner (ADR 0006). Everything else is neither offered nor carried out.
 */
export function chooseObjectiveTools(
  offers: readonly ObjectiveToolOffer[],
  objective?: { id: string },
): ObjectiveTools {
  const tools: ObjectiveTools["tools"][number][] = [];
  const bindings = new Map<string, OperatorToolBinding>();
  for (const { binding, effectOf } of offers)
    for (const tool of binding.tools) {
      const { name } = tool;
      const effect = effectOf(name, objective);
      if (effect !== "read" && effect !== "write-to-owner") continue;
      // The name is all that a call has, so it must not reach another tool than the one judged.
      if (bindings.has(name)) throw new Error(`Two tools are named ${name}`);
      bindings.set(name, binding);
      tools.push(tool);
    }
  return {
    tools,
    invoke: async (name, args, call) =>
      bindings.get(name)?.invoke(name, args, call) ?? {
        kind: "denied",
        reason: "Work on an objective can only read and write to the owner",
      },
  };
}
