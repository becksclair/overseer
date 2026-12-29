import type { OperatorToolBinding } from "@overseer/operator-contract";

/**
 * What the assistant can do for her owner does not depend on the host or on how they reach her. A
 * tool that has a reason to be missing somewhere says so where it is bound, and a test holds every
 * other tool to all of the owner's surfaces.
 */
export const ONLY_THERE = new Map<string, string>();

export function onlyThere<Binding extends Pick<OperatorToolBinding, "tools">>(
  reason: string,
  binding: Binding | undefined,
): Binding | undefined {
  for (const { name } of binding?.tools ?? []) ONLY_THERE.set(name, reason);
  return binding;
}
