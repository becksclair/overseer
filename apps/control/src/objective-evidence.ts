import type { Objective } from "@overseer/protocol";
import { withoutLogins } from "./access-keys.ts";

/** A cut-off look has no model summary yet. Keep the whole reply on file, and offer it on demand. */
export function lookupEvidence(tool: string, args: unknown, result: unknown) {
  return {
    id: `lookup_${crypto.randomUUID()}`,
    text: withoutLogins(`Lookup from ${tool} ${JSON.stringify(args)}\n${JSON.stringify(result)}`),
    sources: [] as [],
  };
}

export function previewLookups(objective: Objective, open?: string): Objective {
  return {
    ...objective,
    evidence: objective.evidence.map((fact) => {
      if (fact.id === open || !fact.id.startsWith("lookup_")) return fact;
      const at = fact.text.indexOf("\n");
      if (at < 0) return fact;
      return {
        ...fact,
        text: fact.text.slice(0, at) + " (open this evidence ID for the full result)",
      };
    }),
  };
}
