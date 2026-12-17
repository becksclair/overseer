import { NO_USAGE } from "./contract.ts";
import type { VisionClient, VisionReply, VisionRequest } from "./contract.ts";

type Script = string | Partial<Extract<VisionReply, { ok: true }>> | VisionReply;

/**
 * A vision client for tests. `respond` sees the request, so a test can answer from frame ids and
 * times. Latency is reported, not waited for.
 */
export function createFakeVision(
  respond: (request: VisionRequest, call: number) => Script | Promise<Script>,
  options: { model?: string; latencyMs?: number } = {},
): VisionClient & { readonly requests: readonly VisionRequest[] } {
  const model = options.model ?? "fake-vision";
  const latencyMs = options.latencyMs ?? 900;
  const requests: VisionRequest[] = [];

  return {
    model,
    requests,
    async look(request) {
      const call = requests.push(request) - 1;
      if (request.signal?.aborted)
        return { ok: false, reason: "aborted", message: "Aborted", model, latencyMs: 0 };

      const script = await respond(request, call);
      if (typeof script === "string")
        return { ok: true, text: script, model, latencyMs, usage: NO_USAGE };
      if (script.ok === false) return script;
      return { text: "", model, latencyMs, usage: NO_USAGE, ...script, ok: true };
    },
  };
}
