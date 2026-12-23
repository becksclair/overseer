import { callUsageRollupSchema, type CallUsageRollup } from "@overseer/protocol";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
type Basis = CallUsageRollup["costBasis"];

export type UsageCurrentCall = { voiceSessionId: string; logicalCallId: string };

/** A receipt is shown only for the call it names, never under another one. */
export function receiptForCall(
  rollup: CallUsageRollup | undefined,
  call: UsageCurrentCall,
): CallUsageRollup | undefined {
  return rollup?.voiceSessionId === call.voiceSessionId &&
    rollup.logicalCallId === call.logicalCallId
    ? rollup
    : undefined;
}

const pad = (value: number) => String(value).padStart(2, "0");

export function formatCallTime(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const rest = `${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  return hours ? `${hours}:${rest}` : rest;
}

/** The running cost in the width of a title bar, and in full for a screen reader and tooltip. */
export function summarizeCallCost(rollup: Pick<CallUsageRollup, "totalCostUsd" | "costBasis">) {
  const { totalCostUsd: amount, costBasis: basis } = rollup;
  if (!Number.isFinite(amount)) return undefined;
  if (basis?.missing && !basis.reported && !basis.estimated) return undefined;

  const value = amount > 0 && amount < 0.01 ? "< $0.01" : usd.format(amount);
  const estimated = !basis || basis.estimated > 0;
  return {
    short: `${estimated && amount >= 0.01 ? "~" : ""}${value}${basis?.missing ? "+" : ""}`,
    full: `${estimated ? "Estimated cost" : "Cost"} so far ${value}${
      basis?.missing ? ", not counting usage without a price" : ""
    }`,
  };
}

export function formatCost(amount: number, basis?: Basis): string {
  if (!Number.isFinite(amount) || (basis?.missing && !basis.reported && !basis.estimated))
    return "Unavailable";
  const value = amount > 0 && amount < 0.01 ? "< $0.01" : usd.format(amount);
  const estimated = basis?.estimated && amount >= 0.01 ? "~" : "";
  return `${estimated}${value}${basis?.missing ? " · partial" : ""}`;
}

export function costSource(basis: Basis): string {
  if (!basis) return "Estimated";
  return (
    [
      basis.reported && "Provider reported",
      basis.estimated && "Estimated",
      basis.missing && "Missing usage or rate",
    ]
      .filter(Boolean)
      .join(" · ") || "No metered usage"
  );
}

export function backendCostBasis(total: Basis, voice: Basis): Basis {
  if (!total || !voice) return undefined;
  return {
    estimated: total.estimated - voice.estimated,
    reported: total.reported - voice.reported,
    missing: total.missing - voice.missing,
  };
}

export function formatCallCost(rollup: CallUsageRollup) {
  const voice = rollup.bySurface.voice.costBasis;
  const backend = backendCostBasis(rollup.costBasis, voice);
  const media = rollup.voice.videoActiveSeconds ? "Voice + video" : "Voice";
  return [
    `Call cost · ${formatCost(rollup.totalCostUsd, rollup.costBasis)}`,
    `${media} ${formatCost(rollup.voiceCostUsd, voice)}`,
    `Brain & tools ${formatCost(rollup.llmCostUsd, backend)}`,
  ];
}

let receipt: AbortController | undefined;

/** A new call supersedes any previous hangup, including a final usage request in flight. */
export function dismissCallReceipt() {
  receipt?.abort();
  receipt = undefined;
}

export function callCostReceipt(
  voiceSessionId: string,
  logicalCallId: string | undefined,
  refresh?: () => Promise<unknown>,
) {
  dismissCallReceipt();
  receipt = new AbortController();
  const { signal } = receipt;
  let finished = false;
  return (response?: unknown) => {
    if (finished || signal.aborted) return;
    finished = true;
    const toast = document.createElement("div");
    toast.className = "call-cost-toast";
    toast.setAttribute("role", "status");
    toast.textContent = "Call cost · Unavailable";
    let refreshing = false;
    const render = (data: unknown) => {
      const parsed = callUsageRollupSchema.safeParse((data as { rollup?: unknown })?.rollup);
      if (!logicalCallId) return;
      const rollup = receiptForCall(parsed.data, { voiceSessionId, logicalCallId });
      if (!rollup) return;
      toast.replaceChildren(
        ...formatCallCost(rollup).map((text) => {
          const line = document.createElement("span");
          line.textContent = text;
          return line;
        }),
      );
    };
    render(response);
    document.body.append(toast);
    const update = (event: Event) => render((event as CustomEvent).detail);
    document.addEventListener("overseer-usage-updated", update, { signal });
    // The control socket often closes at hangup, before the final Brain receipt arrives.
    const recheck = setInterval(async () => {
      if (refreshing || !refresh) return;
      refreshing = true;
      const rollup = await refresh().catch(() => undefined);
      refreshing = false;
      if (toast.isConnected) render({ rollup });
    }, 1500);
    const hide = setTimeout(dismissCallReceipt, 5000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(hide);
        clearInterval(recheck);
        toast.remove();
      },
      { once: true },
    );
  };
}
