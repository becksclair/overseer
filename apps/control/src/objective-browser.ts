import type { Objective } from "@overseer/protocol";
import { z } from "zod";
import type { ObjectiveToolOffer } from "./objective-authority.ts";
import { inspectBrowse, type Browse } from "./objective-browse.ts";
import { objectiveSources } from "./objective-changes.ts";
import { previewLookups } from "./objective-evidence.ts";
import type { ObjectivePurchases } from "./objective-purchase-store.ts";
import { askToBuyTool, objectiveOrder } from "./purchase.ts";
import { validatePublicWebUrl } from "./public-web-verify.ts";

const READ = "browser_page";
const PREPARE = "prepare_purchase";
const CHECK = "purchase_outcome";
const PAY = askToBuyTool.name;
export const OBJECTIVE_BROWSER_TOOLS = [READ, PREPARE, CHECK, PAY];
const controlRef = z.string().min(1).describe("Control ref from the current snapshot.");
const page = z.strictObject({
  tab: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .describe(
      "A name you choose. Use checkout for the sale and a different name for order history.",
    ),
  url: z.string().optional().describe("For a new tab only. Omit to read one that is open."),
  within: z.string().optional().describe("A section ref or body for a wider look."),
  find: z.string().optional(),
  close: z.boolean().optional(),
});
const prepare = z.strictObject({
  ref: controlRef,
  value: z
    .string()
    .optional()
    .describe(
      "Fill a field instead of clicking. Never supply payment details, passwords or codes.",
    ),
  option: z
    .string()
    .optional()
    .describe("Select this option by label or value instead of clicking."),
});
const payment = z.strictObject({
  ref: controlRef,
  order: objectiveOrder,
  conditionEvidence: z
    .string()
    .optional()
    .describe(
      "For a conditional order, what current fact shows the owner's condition holds for this offer? Si la compra depende de una condición, ¿qué dato actual demuestra que se cumple en esta oferta?",
    ),
  matches: z
    .boolean()
    .describe(
      "Does this exact offer, including seller and any commitments, meet the owner's terms and satisfy their conditions now?",
    ),
});
const result = z.strictObject({
  outcome: z
    .enum(["bought", "failed", "unknown"])
    .describe(
      "What the shop or bank actually confirmed. Absence from a list does not prove failure.",
    ),
  attempt: z
    .string()
    .optional()
    .describe(
      "Which attempt this outcome concerns. Defaults to the pending one. Specify the earlier attempt for a late correction.",
    ),
});
const denied = (reason: string) => ({ kind: "denied", reason });
class ActionFailed extends Error {
  constructor(
    message: string,
    readonly snapshot: unknown,
  ) {
    super(message);
  }
}
const unavailable =
  "The chosen browser or tab is unavailable. Tell the owner promptly, including the deadline. If payment may have started, check the order first and never pay twice.";
const tool = (name: string, inputSchema: z.ZodType, description: string) => ({
  name,
  inputSchema,
  description,
  validateRawArguments: true as const,
});

/** Browse inputs are native controls only. Never expose a script, another objective's tab or a profile selector. */
export function objectiveBrowser(
  browse: Browse,
  purchases: ObjectivePurchases,
  objective: Pick<Objective, "id" | "limits" | "revision">,
  validate: typeof validatePublicWebUrl = validatePublicWebUrl,
  onSeen?: (current: Objective) => void,
): ObjectiveToolOffer {
  const { id } = objective;
  const prefix = `objective-${id}-`;
  const tab = prefix + "checkout";
  const attempt = () => purchases.attempt(id);
  const grant = () => purchases.permission(objective);
  const allows = (name: string) =>
    name === CHECK
      ? !!grant() || purchases.history(id).some((row) => row.state !== "bought")
      : !!grant();
  let revision = objective.revision;
  let observed: string[] = [];
  let busy = false;
  const tools = [
    tool(
      READ,
      page,
      "Open or read a real browser page. Name your tabs. Reuse an existing tab without navigating or refreshing, including across checks and after the owner helps. Close your tabs when done. Never close an uncertain payment.",
    ),
    {
      ...tool(
        PREPARE,
        prepare,
        `Only to prepare this purchase in checkout. Click a non-binding control or fill a field. For the binding click use ${PAY} instead. Never solve or bypass human checks, sign in, or enter card details. Ask the owner in chat right away.`,
      ),
      withoutSecrets: askToBuyTool.withoutSecrets,
    },
    {
      ...tool(
        PAY,
        payment,
        "Make the single binding click in checkout now under this objective's confirmed permission. Include every item and the all-in total as currently shown. Do not use for anything outside its terms. Check the outcome afterwards.",
      ),
      withoutSecrets: askToBuyTool.withoutSecrets,
    },
    tool(
      CHECK,
      result,
      "After reading the actual order status, record what happened. Only explicit confirmation of no order and no charge permits another offer within the agreed limits. If uncertain, stop and ask the owner.",
    ),
  ];
  return {
    purchase: { id, allows },
    effectOf: (name, run) => (run?.id !== id ? undefined : name === READ ? "read" : "purchase"),
    binding: {
      tools,
      async invoke(name, args, call) {
        const signal = call.signal ?? new AbortController().signal;
        if (signal.aborted) return denied("This check is over.");
        if (busy) return denied("Finish the previous browser action before continuing.");
        if (name === CHECK) {
          const check = result.parse(args);
          if (check.outcome === "unknown")
            return denied(
              "Leave the order open. Ask the owner in chat before doing anything else.",
            );
          const selected = check.attempt ?? attempt()?.attempt;
          if (
            !selected ||
            !observed.includes(selected) ||
            !purchases.settle(id, selected, check.outcome)
          )
            return denied("Read the order status first and identify the attempt.");
          observed = [];
          const history = purchases.history(id);
          const multiple =
            history.some((row) => row.state === "bought") &&
            history.filter((row) => row.state !== "failed").length > 1;
          return {
            recorded: check.outcome,
            history,
            ...(multiple && {
              next: "Tell the owner immediately about both orders and which payments are confirmed.",
            }),
          };
        }
        busy = true;
        try {
          let update: Objective | undefined;
          const changed = (current: Objective) => {
            update = current;
            return {
              updatedObjective: previewLookups(current),
              next: "The objective changed. Reconsider the offer against the current goal, limits and notes before paying.",
            };
          };
          const reply = await browse.session(signal, async (callBrowser, browser) => {
            const tabs = await inspectBrowse(callBrowser, browser);
            const send: typeof callBrowser = async (action, input) => {
              try {
                return await callBrowser(action, input);
              } catch (error) {
                if (signal.aborted) throw error;
                const view =
                  action !== "snapshot" && input.tab && attempt()?.state !== "checking"
                    ? await callBrowser("snapshot", { tab: input.tab, mode: "aria" }).catch(
                        () => undefined,
                      )
                    : undefined;
                throw new ActionFailed(
                  error instanceof Error ? error.message : String(error),
                  view,
                );
              }
            };
            const current = attempt();
            const sheet = async (target: string, scope: object = {}) => {
              const view = await send("snapshot", { tab: target, mode: "aria", ...scope });
              const history = purchases.history(id);
              observed = history.map((row) => row.attempt);
              const latest = purchases.changedSince(id, revision);
              return {
                kind: "untrusted",
                source: "objective-browser",
                data: {
                  page: view,
                  purchase: current?.state,
                  attemptsNewestFirst: history,
                  ...(latest && changed(latest)),
                },
              };
            };
            if (name === READ) {
              const { url, tab: label, close, ...scope } = page.parse(args);
              const target = prefix + label;
              const existing = tabs.find((row) => row.id === target);
              if (close) {
                if (!existing || (target === tab && current?.state === "checking"))
                  return denied("No such tab or payment is unresolved.");
                await send("tabs", { action: "close", tab: target });
                return { closed: label };
              }
              if (!existing) {
                if (!url) return denied("That tab isn't open. Supply an address to open it.");
                const address = await validate(url);
                if (!address.ok) return denied(address.reason);
                if (target === tab && !grant())
                  return denied("No permission to start checkout. Use a separate read-only tab.");
                const opened = z
                  .object({ browser: z.literal(browser), id: z.literal(target) })
                  .safeParse(
                    await send("tabs", {
                      action: "new",
                      id: target,
                      browser,
                      url: address.url.href,
                      keepOpen: target === tab,
                      readOnly: target !== tab,
                    }),
                  );
                if (!opened.success) return denied(unavailable);
              }
              return sheet(target, scope);
            }
            if (!tabs.some((row) => row.id === tab)) return denied("Open checkout first.");
            signal.throwIfAborted();
            if (name === PREPARE && grant()) {
              const { ref, value, option } = prepare.parse(args);
              if (option !== undefined) await send("select", { tab, ref, values: option });
              else
                await send(value === undefined ? "click" : "fill", {
                  tab,
                  ref,
                  ...(value !== undefined && { value }),
                });
              return sheet(tab);
            }
            if (name !== PAY) return denied("No current permission.");
            const parsed = payment.parse(args);
            if (!parsed.matches) return denied("Discuss the offer with the owner.");
            const claim = purchases.claim({ ...objective, revision }, parsed.order, signal, {
              independent: true,
            });
            if (claim.kind === "changed")
              return {
                kind: "untrusted",
                source: "objective-browser",
                data: { submitted: false, ...changed(claim.current) },
              };
            if (claim.kind !== "claimed") return claim;
            await send("click", { tab, ref: parsed.ref });
            return {
              state: "checking",
              next: "Read checkout without refreshing or open order history separately, then record purchase_outcome. Do not repeat the click.",
            };
          });
          // A failed bridge call never counts as having shown the changed terms.
          if (!update || signal.aborted) return reply;
          onSeen?.(update);
          revision = update.revision;
          return { ...reply, sourceLabels: objectiveSources(update) };
        } catch (error) {
          if (error instanceof ActionFailed)
            return {
              kind: "untrusted",
              source: "objective-browser",
              data: {
                error: error.message,
                page: error.snapshot,
                ...(attempt()?.state === "checking" && {
                  purchase: "checking",
                  next: "The payment may have gone through. Read the order first. Never repeat the click.",
                }),
              },
            };
          if (attempt()?.state === "checking")
            return denied(
              "An order may have gone through. Read checkout or order history without paying again. Tell the owner right away if you cannot determine what happened.",
            );
          return denied(unavailable);
        } finally {
          busy = false;
        }
      },
    },
  };
}
