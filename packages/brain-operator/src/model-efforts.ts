import type { Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";

/**
 * Distinct provider-native effort values a Pi model accepts, in ascending order.
 * Derived from Pi's provider catalog (`getSupportedThinkingLevels` + `thinkingLevelMap`),
 * deduplicating aliases (such as `minimal` -> `"low"` on GPT-6.x) and mapping `"off"` to its
 * wire value (such as `"none"`).
 */
export function providerModelEfforts(model: Model<any>): string[] {
  if (!model.reasoning) return [];
  const seen = new Set<string>();
  const values: string[] = [];
  for (const level of getSupportedThinkingLevels(model)) {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) continue;
    const wire = mapped ?? (level === "off" ? "none" : level);
    if (!seen.has(wire)) {
      seen.add(wire);
      values.push(wire);
    }
  }
  return values;
}
