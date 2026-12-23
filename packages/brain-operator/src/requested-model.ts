import { requestedModelSchema } from "@overseer/operator-contract";
import { claudeRequestEffort, isClaudeBrainModel } from "./anthropic-foreground.ts";
import {
  FIREWORKS_PROVIDER,
  FOREGROUND_PROVIDER,
  foregroundEfforts,
  isForegroundModel,
} from "./fireworks.ts";

/** Project only provider request fields. Never retain the body, which includes conversation text. */
export function requestedModel(body: unknown, modelId: string) {
  if (!body || typeof body !== "object" || !("model" in body) || body.model !== modelId) return;
  if (isClaudeBrainModel(modelId)) {
    if (!("messages" in body) || !Array.isArray(body.messages)) return;
    const effort = claudeRequestEffort(body.messages);
    return requestedModelSchema.safeParse({ model: modelId, effort }).data;
  }
  if (
    isForegroundModel(modelId) &&
    (FOREGROUND_PROVIDER === FIREWORKS_PROVIDER || "messages" in body)
  ) {
    if (
      !("messages" in body) ||
      !Array.isArray(body.messages) ||
      !body.messages.length ||
      !("reasoning_effort" in body) ||
      typeof body.reasoning_effort !== "string" ||
      !foregroundEfforts(modelId).includes(body.reasoning_effort)
    )
      return;
    return requestedModelSchema.safeParse({ model: modelId, effort: body.reasoning_effort }).data;
  }
  if (!("input" in body) || !Array.isArray(body.input)) return;
  const last: unknown = body.input.at(-1);
  if (!last || typeof last !== "object") return;
  // Pi pins the initial effort at top-level `body.reasoning` and inserts `configuration_update`
  // items into `body.input` whenever effort changes, omitting repeats on unchanged turns. The
  // latest `configuration_update` (if any) governs this request; otherwise the top level does.
  let source: object = body;
  for (let i = body.input.length - 1; i >= 0; i -= 1) {
    const item: unknown = body.input[i];
    if (
      item &&
      typeof item === "object" &&
      "type" in item &&
      item.type === "configuration_update"
    ) {
      source = item;
      break;
    }
  }
  let effort: unknown = "unspecified";
  if ("reasoning" in source) {
    const reasoning = source.reasoning;
    if (!reasoning || typeof reasoning !== "object" || !("effort" in reasoning)) return;
    effort = reasoning.effort;
  } else if (source !== body) return;
  return requestedModelSchema.safeParse({ model: modelId, effort }).data;
}
