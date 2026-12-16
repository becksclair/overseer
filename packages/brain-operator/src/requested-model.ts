import { requestedModelSchema } from "@overseer/operator-contract";
import { FIREWORKS_PROVIDER, FOREGROUND_PROVIDER, isForegroundModel } from "./fireworks.ts";

/** Project only provider request fields. Never retain the body, which includes conversation text. */
export function requestedModel(body: unknown, modelId: string) {
  if (!body || typeof body !== "object" || !("model" in body) || body.model !== modelId) return;
  if (
    isForegroundModel(modelId) &&
    (FOREGROUND_PROVIDER === FIREWORKS_PROVIDER || "messages" in body)
  ) {
    if (
      !("messages" in body) ||
      !Array.isArray(body.messages) ||
      !body.messages.length ||
      !("reasoning_effort" in body) ||
      body.reasoning_effort !== "high"
    )
      return;
    return { model: modelId, effort: "high" } as const;
  }
  if (!("input" in body) || !Array.isArray(body.input)) return;
  // Pi appends this turn's configuration after any historical ones. With that format the
  // top-level effort is a constant for cache reuse. Older models use the top level directly.
  const last: unknown = body.input.at(-1);
  if (!last || typeof last !== "object") return;
  const source = "type" in last && last.type === "configuration_update" ? last : body;
  let effort: unknown = "unspecified";
  if ("reasoning" in source) {
    const reasoning = source.reasoning;
    if (!reasoning || typeof reasoning !== "object" || !("effort" in reasoning)) return;
    effort = reasoning.effort;
  } else if (source !== body) return;
  return requestedModelSchema.safeParse({ model: modelId, effort }).data;
}
