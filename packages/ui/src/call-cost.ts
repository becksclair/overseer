import { callUsageRollupSchema, type CallUsageRollup } from "@overseer/protocol";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
type Basis = CallUsageRollup["costBasis"];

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

export function callCostReceipt(
  voiceSessionId: string,
  logicalCallId: string | undefined,
  refresh?: () => Promise<unknown>,
) {
  let finished = false;
  return (response?: unknown) => {
    if (finished) return;
    finished = true;
    const toast = document.createElement("div");
    toast.className = "call-cost-toast";
    toast.setAttribute("role", "status");
    toast.textContent = "Call cost · Unavailable";
    let refreshing = false;
    const render = (data: unknown) => {
      const parsed = callUsageRollupSchema.safeParse((data as { rollup?: unknown })?.rollup);
      if (!parsed.success) return;
      const rollup = parsed.data;
      if (
        !logicalCallId ||
        rollup.voiceSessionId !== voiceSessionId ||
        rollup.logicalCallId !== logicalCallId
      )
        return;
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
    document.addEventListener("overseer-usage-updated", update);
    // The control socket often closes at hangup, before the final Brain receipt arrives.
    const recheck = setInterval(async () => {
      if (refreshing || !refresh) return;
      refreshing = true;
      const rollup = await refresh().catch(() => undefined);
      refreshing = false;
      if (toast.isConnected) render({ rollup });
    }, 1500);
    setTimeout(() => {
      clearInterval(recheck);
      document.removeEventListener("overseer-usage-updated", update);
      toast.remove();
    }, 5000);
  };
}
