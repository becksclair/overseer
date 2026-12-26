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
  opens?: Opening;
};
export type Reopening = RequestCall & { opens: Opening };

const isAddress = (value: unknown): value is string =>
  typeof value === "string" && /^https?:\/\/\S+$/i.test(value) && URL.canParse(value);

/**
 * The address that a call opens, if that is all it can do: exactly one argument is an address, as a
 * whole, and it is called `url`. An address that is typed into a page stands in another argument,
 * and one within a script is only a part of it.
 */
export function openingOf(args: Record<string, unknown>): Opening | undefined {
  const { url } = args;
  if (!isAddress(url) || Object.values(args).filter(isAddress).length !== 1) return;
  return { address: url, arguments: args };
}

/** Two addresses that differ only in the part after "#" can be one page. */
const pageOf = (address: string) => address.split("#", 1)[0]!;

/**
 * What a look may open again. Nobody can tell which call paid, so it takes the last one since the
 * approval that did more than open an address: whichever paid came no later. An address counts if it
 * was opened after that and not at any time before. Without such a call, opening the address may
 * itself have been the payment, and then none counts.
 */
export function reopenable(calls: readonly RequestCall[], approval: RequestCall): Reopening[] {
  const ran = calls.filter(({ state }) => state !== "declined" && state !== "not_run");
  const since = ran.indexOf(approval) + 1;
  const lastAct = ran.findLastIndex(({ opens, purchase }) => !opens && !purchase);
  if (since === 0 || lastAct < since) return [];
  const before = new Set(
    ran.slice(0, lastAct).flatMap(({ opens }) => (opens ? pageOf(opens.address) : [])),
  );
  const found = new Map<string, Reopening>();
  for (const call of ran.slice(lastAct + 1)) {
    const { opens, state } = call;
    if (opens && state === "done" && !before.has(pageOf(opens.address)))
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
  `The owner approved a purchase, its one click was made, and nobody knows yet whether the order went through. This job finds out by looking, for example at the shop's own list of orders. ${lookLimits(calls)} It cannot click, type, run scripts in a page or ask for an approval, so a second payment is out of reach. If a page that you open again does not come, because its tab is gone for example, say so and do not look for another way. Between looks, wait with ${waitToLookTool.name} for as long as you think right: a shop can be slow to list an order. The owner hears nothing of this look until you report, and your report is what they get, so end with it: the order is listed and how it stands, or it is still open and what you saw. However long an order stays missing, that does not show that it failed or that nothing was charged. Only the shop or the card's own statement can.`;

/** For the owner, if the look ended without a report. It says nothing about the payment. */
export const LOOK_BROKE_OFF =
  "The look at what became of the purchase broke off before it had an answer. That says nothing about the payment: the order may have gone through, and whether it did is still open.";
