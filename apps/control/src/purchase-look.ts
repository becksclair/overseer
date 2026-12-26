/**
 * A later look at what became of a purchase whose outcome is open (owner decision, 26 December
 * 2026). A worker does it on its own, also after the request or the call has ended. When and how
 * often it looks is its own decision. What is enforced here is that it only reads and belongs to
 * one purchase.
 */
import { z } from "zod";
import type { AllowedCallOutcome } from "./portable-mcp-pool.ts";
import { sleepUntilAbort } from "./sleep-until-abort.ts";

/** A call that opens an address. */
export type Opening = { address: string; arguments: Record<string, unknown> };

/** One call of a request that may have changed something, as far as a look needs to know it. */
export type RequestCall = {
  plugin: string;
  server: string;
  tool: string;
  state: "approved" | "declined" | AllowedCallOutcome;
  /** It asked about a purchase and did nothing itself. */
  purchase?: object;
  /** It only read, and is known here for the addresses that it was given. */
  isRead?: true;
  /** Set if it did no more than open one. Then a look may be able to repeat it. */
  opens?: Opening;
  /** Every address that it was given, also by a call that did more. */
  visits?: readonly string[];
};
export type Reopening = RequestCall & { opens: Opening };

/**
 * The tools that are known to do no more than load an address, with the arguments that change
 * nothing about that: those of the owner's browser plugin, of Chrome DevTools MCP and of Playwright
 * MCP. No hint and no argument name shows this of any other tool: a button can take a `url` as well.
 */
const NAVIGATION: Record<string, readonly string[]> = {
  browser_open: ["url", "target"],
  browser_navigate: ["url", "tab_id", "target"],
  navigate_page: ["url", "type", "pageId", "timeout", "ignoreCache"],
  new_page: ["url", "background", "isolatedContext", "timeout"],
};

/** The address that a call opens, if that is all it does. */
export function openingOf(tool: string, args: Record<string, unknown>): Opening | undefined {
  const known = Object.hasOwn(NAVIGATION, tool) ? NAVIGATION[tool]! : [];
  const { url, type = "url" } = args;
  // Any other type goes back, forward or to the same page again.
  if (type !== "url" || Object.keys(args).some((name) => !known.includes(name))) return;
  if (typeof url !== "string" || !/^https?:$/u.test(URL.parse(url)?.protocol ?? "")) return;
  return { address: url, arguments: args };
}

/**
 * One spelling for each page. The part after "#" stays in the browser, and a browser adds a scheme
 * that was left out or changes it.
 */
function pageOf(address: string) {
  const known = URL.parse(address);
  const url = /^https?:$/u.test(known?.protocol ?? "") ? known : URL.parse(`https://${address}`);
  return url ? url.host + url.pathname + url.search : undefined;
}

/** An address in a longer text, such as a script. */
const ADDRESS = /https?:\/\/[^\s"'`<>\\]+/giu;

/** The pages that the arguments of a call name, whatever the tool does with them. */
export function visitsOf(args: unknown): string[] {
  if (typeof args === "string")
    return [args, ...(args.match(ADDRESS) ?? [])].flatMap((address) => pageOf(address) ?? []);
  return typeof args === "object" && args !== null ? Object.values(args).flatMap(visitsOf) : [];
}

const toRun = (calls: readonly RequestCall[]) =>
  calls.filter(({ state }) => state !== "declined" && state !== "not_run");

/** Whether anything went out after the approval that can have been its click. */
export function mayHavePaid(calls: readonly RequestCall[], approval: RequestCall): boolean {
  const ran = toRun(calls);
  return ran.slice(ran.indexOf(approval) + 1).some(({ purchase, isRead }) => !purchase && !isRead);
}

/**
 * What a look may open again. Nobody can tell which call paid, so it takes the last one since the
 * approval that did more than open an address: whichever paid came no later. An address counts if it
 * was opened after that and not visited at any time before, however that was done. Without such a
 * call, opening the address may itself have been the payment, and then none counts. The same goes for
 * what was opened after the approval of another purchase.
 */
export function reopenable(calls: readonly RequestCall[], approval: RequestCall): Reopening[] {
  const ran = toRun(calls);
  const since = ran.indexOf(approval) + 1;
  const lastAct = ran.findLastIndex(
    ({ opens, purchase, isRead }) => !opens && !purchase && !isRead,
  );
  if (since === 0 || lastAct < since) return [];
  const before = new Set(ran.slice(0, lastAct + 1).flatMap(({ visits = [] }) => visits));
  const after = ran.slice(lastAct + 1);
  const nextPurchase = after.findIndex(({ purchase }) => purchase);
  const found = new Map<string, Reopening>();
  for (const call of nextPurchase < 0 ? after : after.slice(0, nextPurchase)) {
    const { opens, state } = call;
    if (opens && state === "done" && !before.has(pageOf(opens.address)!))
      found.set(shownCall(call as Reopening), call as Reopening);
  }
  return [...found.values()];
}

export const shownCall = ({ plugin, tool, opens }: Reopening) =>
  `${plugin}: ${tool}(${JSON.stringify(opens.arguments)})`;

const listed = (calls: readonly Reopening[]) =>
  calls.length
    ? `Opening these again, with exactly these arguments:\n${calls.map((call) => `- ${shownCall(call)}`).join("\n")}`
    : "There is no address that you can open again, because none was opened after the payment with nothing but reading since. Read the tab that is open, and say in your report that it may be out of date.";

export const lookLimits = (calls: readonly Reopening[]) =>
  `This job only looks at what became of a purchase, so it can use tools that only read, and nothing else. ${listed(calls)}`;

const lookSchema = z.strictObject({
  minutes: z.number().positive().describe("How long to wait. Parts of a minute are fine."),
});

export const waitToLookTool = {
  name: "wait_to_look_again",
  description:
    "Wait before you look again. You decide how long and how often. It goes on although the request or the call has ended.",
  inputSchema: lookSchema,
  validateRawArguments: true as const,
};

/** The clock of a computer that slept is ahead of its timers, so it is read again now and then. */
const CLOCK_CHECK_MS = 60_000;

export async function waitToLook(rawArgs: unknown, signal: AbortSignal | undefined) {
  const parsed = lookSchema.safeParse(rawArgs);
  if (!parsed.success) return { kind: "denied" as const, reason: z.prettifyError(parsed.error) };
  const due = Date.now() + parsed.data.minutes * 60_000;
  for (let left = due - Date.now(); left > 0; left = due - Date.now()) {
    await sleepUntilAbort(Math.min(left, CLOCK_CHECK_MS), signal);
    if (signal?.aborted)
      return { kind: "denied" as const, reason: "The look was stopped while it waited." };
  }
  return { kind: "done" as const, now: new Date().toISOString() };
}

/** What the worker is told instead of the rule for the last click of a purchase. */
export const lookRule = (calls: readonly Reopening[]) =>
  `The owner approved a purchase. Its one click was made or may have been made, and nobody knows yet whether the order went through. This job finds out by looking, for example at the shop's own list of orders. ${lookLimits(calls)} Overseer refuses every other call, and this job cannot ask for an approval. What a page does by itself while it loads is not checked, so that alone does not rule out a second payment. Do not submit anything. If a page wants something confirmed, paid or sent again, leave it and report that. If a page that you open again does not come, because its tab is gone for example, say so and do not look for another way. A page can lead on to another one, so if what you see has an address, report the one where you ended up. Between looks, wait with ${waitToLookTool.name} for as long as you think right: a shop can be slow to list an order. The owner hears nothing of this look until you report, and your report is what they get, so end with it: the order is listed and how it stands, or it is still open and what you saw. However long an order stays missing, that does not show that it failed or that nothing was charged. Only the shop or the card's own statement can.`;

/** For the owner, if the look ended without a report. How it ended says nothing about the payment. */
const withoutAnswer = (ended: string) =>
  `The look at what became of the purchase ${ended} before it had an answer. That says nothing about the payment: the order may have gone through, and whether it did is still open.`;
export const LOOK_BROKE_OFF = withoutAnswer("broke off");
export const LOOK_STOPPED = withoutAnswer("was stopped");
