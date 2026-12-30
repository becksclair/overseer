/** The real classifier for a count: metered, and without paying twice for the same words. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createDecisionsClassifier as current } from "../packages/provider-openai/src/intent.ts";
import { readMeteredResponse } from "../packages/provider-openai/src/request-usage.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

/** Well over what one request costs, so that those under way cannot pass the limit together. */
export const MOST_PER_REQUEST_USD = 0.001;

export async function countedClassifier(options: {
  /** The most that may be noted for the purpose. Looked at before each request. */
  limitUsd: number;
  /**
   * A file that keeps every answer, so that what is asked in the same words again costs nothing. For
   * a change to what is made of the answers.
   */
  answers?: string | undefined;
  /** The path of another version of `intent.ts` to count instead. */
  version?: string | undefined;
}) {
  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  const { answers: file, version } = options;
  const createDecisionsClassifier: typeof current = version
    ? (await import(resolve(version))).createDecisionsClassifier
    : current;
  const meter = meterCalls({ limitUsd: options.limitUsd });
  const answers = new Map<string, unknown>(
    file && existsSync(file) ? Object.entries(JSON.parse(readFileSync(file, "utf8"))) : [],
  );
  // Also when the run is cut short: they are paid for.
  if (file)
    process.on("exit", () =>
      writeFileSync(file, JSON.stringify(Object.fromEntries(answers)), { mode: 0o600 }),
    );
  const ask = async (url: string | URL | Request, init?: RequestInit) => {
    const asked = String(init?.body);
    const known = answers.get(asked);
    if (known) return Response.json(known);
    const release = await meter.hold(MOST_PER_REQUEST_USD, MOST_PER_REQUEST_USD);
    if (!release) throw new Error(meter.refusal(MOST_PER_REQUEST_USD));
    try {
      const response = await fetch(url, init);
      if (response.ok) {
        const { model } = JSON.parse(asked) as { model: string };
        const isDecision = String(url).endsWith("/decisions");
        // Noted here, before the next request can take the room that this one held.
        const answer = (await readMeteredResponse(
          response.clone(),
          isDecision ? `${model}:decisions` : model,
          new Date().toISOString(),
          meter.observe,
        )) as object;
        // Read from the file it costs nothing.
        answers.set(asked, { ...answer, usage: { input_tokens: 0, output_tokens: 0 } });
      }
      return response;
    } catch (error) {
      meter.lost();
      throw error;
    } finally {
      release();
    }
  };
  const classify = createDecisionsClassifier({
    apiKey,
    // It includes the wait for others under way when the limit is near.
    timeoutMs: 60_000,
    fetch: ask as typeof fetch,
    onError: (error) => {
      throw error;
    },
  });
  return { classify, meter };
}
