/**
 * Entry point compiled by `compiled.test.ts` with overseerd's `bun build --compile` flags. Runs a
 * turn, a steer and an abort through the operator contract against the loopback fixture, shuts
 * the manager down, then prints `RESULT {json}` and returns without `process.exit()`,
 * so the test can tell whether it ends by itself.
 *
 * The stored credential may be expired. Pi's refresh posts to the real OAuth token URL, so this
 * test-only entry sends that one URL to the fixture's `BRAIN_TOKEN_URL` and refuses any other
 * non-loopback request, counting it in `outbound`. Production code is unchanged.
 */
import type { OperatorEvent } from "@overseer/operator-contract";
import { BRAIN_PROVIDER } from "../index.ts";
import { OwnersManager } from "./owners-manager.ts";
import { noticeLingering } from "./linger.ts";

const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const outbound: string[] = [];
const realFetch = globalThis.fetch;
const loopback = (url: URL) => {
  if (url.hostname === "127.0.0.1") return true;
  outbound.push(url.host);
  return false;
};
const tokenUrl = new URL(process.env.BRAIN_TOKEN_URL!);
if (!loopback(tokenUrl)) throw new Error("BRAIN_TOKEN_URL must be loopback");
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === OPENAI_TOKEN_URL) return realFetch(tokenUrl, { ...init, redirect: "error" });
    if (!loopback(url)) return Promise.reject(new Error("outbound request refused"));
    return realFetch(input, init);
  },
  {
    preconnect: (url: string | URL) => {
      if (loopback(new URL(String(url)))) realFetch.preconnect(url);
    },
  },
);

const manager = new OwnersManager({
  credentialsFile: process.env.BRAIN_CREDENTIALS!,
  systemPrompt: "You are a compiled test brain.",
  baseUrl: process.env.BRAIN_BASE_URL!,
});
const operator = await manager.create(
  "compiled",
  1,
  { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] },
  "full-access",
);
const controller = new AbortController();
const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();

async function run(): Promise<OperatorEvent[]> {
  const seen: OperatorEvent[] = [];
  while (true) {
    const next = await events.next();
    if (next.done) return seen;
    seen.push(next.value);
    if (["completed", "failed", "cancelled"].includes(next.value.kind)) return seen;
  }
}
const summary = (seen: OperatorEvent[]) => ({
  texts: seen.flatMap((e) => (e.kind === "assistant-text" ? [e.text] : [])),
  terminal: seen.at(-1)?.kind,
});

await operator.dispatch({ kind: "prompt", text: "compiled hello", commandId: "c1" });
const turn = summary(await run());

// The answer to "slow" ends only once it has been steered.
await fetch(`${process.env.BRAIN_BASE_URL}/__pause`);
await operator.dispatch({ kind: "prompt", text: "slow", commandId: "c2" });
await operator.dispatch({ kind: "prompt", text: "steered", commandId: "c3", delivery: "steer" });
await fetch(`${process.env.BRAIN_BASE_URL}/__resume`);
const steer = summary(await run());

const fixtureRequests = async () =>
  ((await (await fetch(`${process.env.BRAIN_BASE_URL}/__state`)).json()) as { requests: number })
    .requests;
const before = await fixtureRequests();
await operator.dispatch({ kind: "prompt", text: "to abort", commandId: "c4" });
// Abort only once the request is streaming, so the provider side sees the cancellation.
while ((await fixtureRequests()) === before) await Bun.sleep(5);
await operator.dispatch({ kind: "abort", commandId: "a1" });
const abort = summary(await run());

controller.abort();
await manager.close();
console.log(`RESULT ${JSON.stringify({ turn, steer, abort, outbound })}`);
noticeLingering();
