import type { OperatorToolBinding } from "@overseer/operator-contract";

/**
 * What a tool does, as the host that offers it knows. `own-session` is her JavaScript session, which
 * the owner lets her use without asking. `other` is anything else that changes something or reaches
 * anyone else.
 */
export type ObjectiveToolEffect =
  | "read"
  | "write-to-owner"
  | "own-session"
  | "purchase"
  | "grant"
  | "other";

type Permission = {
  id: string;
  allows: (name: string) => boolean;
  denialReason?: (name: string) => string | undefined;
};

export type ObjectiveToolOffer = {
  binding: OperatorToolBinding;
  purchase?: Permission;
  grant?: Permission;
  /** Never from what a connected service says of itself. Undefined for a tool nobody has judged. */
  effectOf: (tool: string, objective?: { id: string }) => ObjectiveToolEffect | undefined;
};

export type ObjectiveTools = Pick<OperatorToolBinding, "tools" | "invoke">;

/**
 * An unattended run can read, write to the owner and use its JavaScript session. Any other effect
 * needs a live permission for this objective, both at discovery and when the call arrives (ADR 0006).
 */
export function chooseObjectiveTools(
  offers: readonly ObjectiveToolOffer[],
  objective?: { id: string },
): ObjectiveTools {
  const tools: ObjectiveTools["tools"][number][] = [];
  const bindings = new Map<string, OperatorToolBinding["invoke"]>();
  for (const { binding, effectOf, purchase, grant } of offers)
    for (const tool of binding.tools) {
      const { name } = tool;
      const effect = effectOf(name, objective);
      const permission = effect === "grant" ? grant : effect === "purchase" ? purchase : undefined;
      const permitted = () =>
        effect === "read" ||
        effect === "write-to-owner" ||
        effect === "own-session" ||
        (permission && permission.id === objective?.id && permission.allows(name));
      if (!permitted()) continue;
      // The name is all that a call has, so it must not reach another tool than the one judged.
      if (bindings.has(name)) throw new Error(`Two tools are named ${name}`);
      bindings.set(name, async (_, args, call) =>
        permitted()
          ? binding.invoke(name, args, call)
          : {
              kind: "denied",
              reason:
                permission?.denialReason?.(name) ??
                (effect === "grant"
                  ? "This goal or its permission has changed. Check the latest evidence before continuing."
                  : `The ${effect} permission no longer holds.`),
            },
      );
      tools.push(tool);
    }
  return {
    tools,
    invoke: async (name, args, call) =>
      bindings.get(name)?.(name, args, call) ?? {
        kind: "denied",
        reason: "This tool is unavailable for this objective.",
      },
  };
}
