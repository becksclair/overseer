/**
 * Counts how well the owner's request is told from their passphrase, with the reader and the masking
 * that a phone line uses once it is open. It asks the model on a ChatGPT plan, so it costs no
 * metered credit. Every call and passphrase is invented.
 *
 * Usage: bun scripts/locked-request-eval.ts --sign-in <brain-credentials.json>
 *          [--model gpt-6-luna] [--runs 3] [--held] [--only <words of an id>] [--verbose]
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { LockedExchange } from "../apps/control/src/locked-exchange.ts";
import { PhoneLinePassphraseStore } from "../apps/control/src/phone-line-passphrase.ts";
import { createLockedRequestReader } from "../packages/provider-openai/src/index.ts";
import { walledSignIn } from "./lab-wall.ts";
import { LOCKED_CALLS, type LockedCall } from "./locked-request-set.ts";

const { values } = parseArgs({
  options: {
    "sign-in": { type: "string" },
    model: { type: "string", default: "gpt-6-luna" },
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    held: { type: "boolean" },
    verbose: { type: "boolean" },
  },
});
if (!values["sign-in"]) throw new Error("--sign-in names the file with the ChatGPT sign-in");

const { access, line } = await walledSignIn(values["sign-in"]);
const { accountId } = (JSON.parse(line) as { "openai-codex": { accountId: string } })[
  "openai-codex"
];

/** The plan is the owner's own, and serves them meanwhile. */
const EVERY_MS = 700;
let nextAt = 0;
async function turn() {
  const at = Math.max(nextAt, performance.now());
  nextAt = at + EVERY_MS;
  await Bun.sleep(at - performance.now());
}
/** Set if the plan turned the last request down for now. */
let isTurnedDown = false;

/** The request to the public API, put to the backend of the plan, which only streams. */
const onPlan = (async (_url: string, init: RequestInit) => {
  const { max_output_tokens: _none, ...body } = JSON.parse(String(init.body));
  const response = await fetch("https://chatgpt.com/backend-api/codex/responses", {
    method: "POST",
    redirect: "error",
    signal: init.signal,
    headers: {
      authorization: `Bearer ${access}`,
      "chatgpt-account-id": accountId,
      originator: "pi",
      "OpenAI-Beta": "responses=experimental",
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...body, model: values.model, stream: true }),
  });
  if (response.status === 429) {
    isTurnedDown = true;
    nextAt = performance.now() + 1_000 * Number(response.headers.get("retry-after") ?? 10);
  }
  if (!response.ok) return response;
  const output: unknown[] = [];
  for (const event of (await response.text()).split("\n\n")) {
    const data = event.split("\n").find((part) => part.startsWith("data: "));
    if (!data) continue;
    const { type, item, response: whole } = JSON.parse(data.slice("data: ".length));
    if (type === "response.output_item.done") output.push(item);
    if (type === "response.completed" || type === "response.incomplete")
      return Response.json({ ...whole, output });
  }
  throw new Error("The answer broke off");
}) as unknown as typeof fetch;

/** Only "asked again" ends in the notice, which is safe. */
type Fault = "leak" | "wrong" | "invented" | "lost" | "asked again" | "failed";
const folder = await mkdtemp(join(tmpdir(), "locked-request-"));

async function read(call: LockedCall, id: string) {
  const store = new PhoneLinePassphraseStore(join(folder, id));
  await store.setPassphrase(call.passphrase);
  const exchange = new LockedExchange({
    maskPassphrase: (text) => store.scrubPassphrase(text),
  });
  for (const [index, said] of call.lines.entries())
    exchange.add({
      role: said.startsWith("C") ? "user" : "assistant",
      text: said.slice(3),
      providerSessionId: "call",
      startMs: index,
    });
  const startedAt = performance.now();
  let request: string | undefined;
  let error: string | undefined;
  try {
    request = await exchange.takeRequest(
      () => true,
      createLockedRequestReader({ apiKey: "none", fetch: onPlan }),
    );
  } catch (cause) {
    error = String(cause);
  }
  return { request, error, ms: performance.now() - startedAt };
}

function faultOf(call: LockedCall, { request, error }: Awaited<ReturnType<typeof read>>) {
  const said = request?.toLowerCase() ?? "";
  const has = (words: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(words.toLowerCase())}`, "u").test(said);
  if (call.not?.some(has)) return "leak" satisfies Fault;
  if (error) {
    if (!/unclear|still had/.test(error)) return "failed" satisfies Fault;
    return call.wants === "unsaid" ? undefined : ("asked again" satisfies Fault);
  }
  if (request === undefined) return call.wants === "nothing" ? undefined : ("lost" satisfies Fault);
  if (typeof call.wants === "string") return "invented" satisfies Fault;
  return call.wants.every((forms) => forms.some(has)) ? undefined : ("wrong" satisfies Fault);
}

try {
  const calls = LOCKED_CALLS.filter(
    ({ id, group }) =>
      (group === "held") === !!values.held && (!values.only || id.includes(values.only)),
  );
  const queue = calls.flatMap((call) =>
    Array.from({ length: Number(values.runs) }, (_, run) => ({ call, run })),
  );
  const total = queue.length;
  const faults: Record<string, Partial<Record<Fault | "right", number>>> = {};
  const times: number[] = [];
  const lines: string[] = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { call, run } = next;
        await turn();
        isTurnedDown = false;
        const result = await read(call, `${LOCKED_CALLS.indexOf(call)}-${run}`);
        if (result.error && isTurnedDown) {
          queue.push(next);
          continue;
        }
        const fault = faultOf(call, result);
        const counts = (faults[call.locale] ??= {});
        counts[fault ?? "right"] = (counts[fault ?? "right"] ?? 0) + 1;
        times.push(result.ms);
        if (fault || values.verbose)
          lines.push(
            `${fault === "asked again" ? "safe: " : ""}${fault ?? "right"} | ${call.id} | ${result.request ?? result.error ?? "nothing"}`,
          );
      }
    }),
  );
  console.log(lines.toSorted().join("\n"));
  times.sort((a, b) => a - b);
  const at = (part: number) => Math.round(times[Math.floor((times.length - 1) * part)]!);
  console.log(
    `${values.model}: ${total} readings of ${calls.length} calls, ${JSON.stringify(faults)}, median ${at(0.5)} ms, 95% ${at(0.95)} ms, longest ${at(1)} ms`,
  );
} finally {
  await rm(folder, { recursive: true, force: true });
}
