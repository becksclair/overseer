/**
 * A later look at what became of a purchase whose outcome is open (owner decision, 26 December
 * 2026). A worker does it on its own, also after the request or the call has ended. When and how
 * often it looks is its own decision. What is enforced here is that it only reads.
 */
import { unescape } from "node:querystring";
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
  /** It only read, or scrolled. */
  isRead?: boolean;
  opens?: Opening;
  args?: unknown;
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

/** Whether these tools can open the page of a shop, whatever they were used for so far. */
export const canBrowse = (tools: readonly { name: string }[]) =>
  tools.some(({ name }) => Object.hasOwn(NAVIGATION, name));

/** The arguments of the one tool that is known to do no more than scroll a page. */
const SCROLLS: Record<string, readonly string[]> = {
  browser_scroll: ["tab_id", "target", "appshot_id", "delta_x", "delta_y", "x", "y"],
};

const takesOnly = (
  tools: Record<string, readonly string[]>,
  tool: string,
  args: Record<string, unknown>,
) => Object.hasOwn(tools, tool) && Object.keys(args).every((name) => tools[tool]!.includes(name));

/** Whether a call only scrolls, which pays for nothing, although it is not marked as reading. */
export const onlyScrolls = (tool: string, args: Record<string, unknown>) =>
  takesOnly(SCROLLS, tool, args);

/** The address that a call opens, if that is all it does. */
export function openingOf(tool: string, args: Record<string, unknown>): Opening | undefined {
  const { url, type = "url" } = args;
  // Any other type goes back, forward or to the same page again.
  if (type !== "url" || !takesOnly(NAVIGATION, tool, args)) return;
  if (typeof url !== "string" || !/^https?:$/u.test(URL.parse(url)?.protocol ?? "")) return;
  return { address: url, arguments: args };
}

/** The path of an address as a browser asks for it. Only one that names no host needs a base. */
const pathOf = (address: string, base?: string) => URL.parse(address, base)?.pathname ?? "";
const spellings = (path: string) => [path, unescape(path)];
/** A script can have a backslash before each slash, and a shop can take two slashes for one. */
const plain = (text: string) => text.replaceAll("\\", "").replaceAll(/\/+/gu, "/").toLowerCase();

/** The path of a text that is an address, and those that stand on their own in it, as in a script. */
const pathsIn = (text: string) => [
  pathOf(text),
  ...text
    .replaceAll("\\/", "/")
    .split(/[\s"'`<>?#&=]/u)
    .filter((part) => part.includes("/"))
    .map((part) => pathOf(part, "http://host")),
];

/** All that calls were given, as it is written and with each path in it as a browser asks for it. */
const textOf = (calls: readonly RequestCall[]) =>
  plain(
    JSON.stringify(
      calls.map(({ args }) => args),
      (_, value: unknown) =>
        typeof value === "string" ? [value, ...pathsIn(value).flatMap(spellings)].join(" ") : value,
    ),
  );

/**
 * Whether the path of an address, as it is written or as a browser asks for it, occurs in a text.
 * Its host can be left out there or be spelled in another way.
 */
function isNamedIn(text: string, address: string) {
  const written = address.replace(/^[^:]*:[\\/]*[^\\/?#]*/u, "").replace(/[?#].*$/su, "");
  return [written, pathOf(address)]
    .flatMap(spellings)
    .some((path) => text.includes(plain(path).replace(/\/$/u, "")));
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
 * was opened after that and its path is nowhere in what any call until then was given. Without such a
 * call, opening the address may itself have been the payment, and then none counts. Neither does any
 * if more than one purchase was approved, as it may belong to the other.
 */
export function reopenable(calls: readonly RequestCall[]): Reopening[] {
  const ran = toRun(calls);
  const lastAct = ran.findLastIndex(
    ({ opens, purchase, isRead }) => !opens && !purchase && !isRead,
  );
  const approvals = ran.filter(({ purchase }) => purchase);
  if (approvals.length !== 1 || lastAct < ran.indexOf(approvals[0]!)) return [];
  const given = textOf(ran.slice(0, lastAct + 1));
  const found = new Map<string, Reopening>();
  for (const call of ran.slice(lastAct + 1)) {
    const { opens, state } = call;
    if (opens && state === "done" && !isNamedIn(given, opens.address))
      found.set(shownCall(call as Reopening), call as Reopening);
  }
  return [...found.values()];
}

export const shownCall = ({ plugin, tool, opens }: Reopening) =>
  `${plugin}: ${tool}(${JSON.stringify(opens.arguments)})`;

const listed = (calls: readonly Reopening[]) =>
  calls.length
    ? `Opening these again, with exactly these arguments:\n${calls.map((call) => `- ${shownCall(call)}`).join("\n")}`
    : "There is no address that you can open again. That takes one that was new after the payment, with nothing but reading since, and no second purchase that was approved in the request. Read the tab that is open, and say in your report that it may be out of date.";

export const lookLimits = (calls: readonly Reopening[]) =>
  `This job only looks at what became of a purchase, so it can use tools that only read, and nothing else. ${listed(calls)}`;

const lookSchema = z.strictObject({
  minutes: z.number().positive().describe("How long to wait. Parts of a minute are fine."),
});

export const waitToLookTool = {
  name: "wait_to_look_again",
  description:
    "Wait before you look again. You decide how long and how often. It goes on although the request or the call has ended. If there is something else to check meanwhile, it returns at once with that in `also_check`. Your report then has to cover both.",
  inputSchema: lookSchema,
  validateRawArguments: true as const,
};

/** For the worker of a look that goes on after its result was filed. */
export const LOOK_FILED = {
  kind: "denied" as const,
  reason:
    "This look ended when its result was filed. That result stands, and nothing more of this look runs or is filed.",
};

type Passed = "taken" | "over" | "withdrawn";

/** What a look is to check as well, once it runs. It gets that when it waits, and then waits no longer. */
export class AlsoToCheck {
  readonly #unread = new Set<{ message: string; settle: (as: Passed) => void }>();
  /** Aborts once there is something to take, or once nothing more can come. */
  came = new AbortController();
  /** A look that has ended, whichever way, takes nothing more. */
  isOver = false;

  /** Resolves once the look has taken it, has ended without it, or was not to get it any more. */
  async pass(message: string, signal: AbortSignal | undefined): Promise<Passed> {
    if (signal?.aborted) return "withdrawn";
    if (this.isOver) return "over";
    const { promise, resolve } = Promise.withResolvers<Passed>();
    const one = { message, settle: resolve };
    const withdraw = () => {
      this.#unread.delete(one);
      resolve("withdrawn");
    };
    signal?.addEventListener("abort", withdraw, { once: true });
    this.#unread.add(one);
    this.came.abort();
    return promise.finally(() => signal?.removeEventListener("abort", withdraw));
  }

  take(): string[] {
    return this.#empty("taken");
  }
  end(): void {
    this.isOver = true;
    this.#empty("over");
  }

  #empty(as: Passed): string[] {
    const unread = [...this.#unread];
    this.#unread.clear();
    this.came.abort();
    this.came = new AbortController();
    for (const { settle } of unread) settle(as);
    return unread.map(({ message }) => message);
  }
}

/** The clock of a computer that slept is ahead of its timers, so it is read again now and then. */
const CLOCK_CHECK_MS = 60_000;

export async function waitToLook(
  rawArgs: unknown,
  signal: AbortSignal | undefined,
  also: AlsoToCheck,
) {
  const parsed = lookSchema.safeParse(rawArgs);
  if (!parsed.success) return { kind: "denied" as const, reason: z.prettifyError(parsed.error) };
  const due = Date.now() + parsed.data.minutes * 60_000;
  for (let left = due - Date.now(); left > 0; left = due - Date.now()) {
    const ends = signal ? AbortSignal.any([signal, also.came.signal]) : also.came.signal;
    await sleepUntilAbort(Math.min(left, CLOCK_CHECK_MS), ends);
    if (signal?.aborted)
      return { kind: "denied" as const, reason: "The look was stopped while it waited." };
    if (also.isOver) return LOOK_FILED;
    const more = also.take();
    if (more.length)
      return { kind: "done" as const, now: new Date().toISOString(), also_check: more };
  }
  return { kind: "done" as const, now: new Date().toISOString() };
}

/** What the worker is told instead of the rule for the last click of a purchase. */
export const lookRule = (calls: readonly Reopening[]) =>
  `The owner approved a purchase. Its one click was made or may have been made, and nobody knows yet whether the order went through. This job finds out by looking, for example at the shop's own list of orders. ${lookLimits(calls)} Overseer refuses every other call, and this job cannot ask for an approval. What a page does by itself while it loads is not checked, so that alone does not rule out a second payment. Do not submit anything. If a page wants something confirmed, paid or sent again, leave it and report that. If a page that you open again does not come, because its tab is gone for example, say so and do not look for another way. A page can lead on to another one, so if what you see has an address, report the one where you ended up. Between looks, wait with ${waitToLookTool.name} for as long as you think right: a shop can be slow to list an order. The owner hears nothing of this look until you report, and your report is what they get. The first result you file ends this look, whatever you were told about filing another one, so do that last: the order is listed and how it stands, or it is still open and what you saw. However long an order stays missing, that does not show that it failed or that nothing was charged. Only the shop or the card's own statement can.`;

/** For the owner, if the look ended without a report. How it ended says nothing about the payment. */
const withoutAnswer = (ended: string) =>
  `The look at what became of the purchase ${ended} before it had an answer. That says nothing about the payment: the order may have gone through, and whether it did is still open.`;
export const LOOK_BROKE_OFF = withoutAnswer("broke off");
export const LOOK_STOPPED = withoutAnswer("was stopped");
