import { pluginMcpApprovalSchema, type PluginMcpApproval } from "@overseer/protocol";
import {
  daemonToolScopeKey,
  type DaemonApprovalCommand,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";
import type { Ledger } from "./ledger.ts";
import type { PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";

export const pluginApprovalPrefix = "daemon:plugin:";

const APPROVAL_TTL_MS = 2 * 60_000;
const HIDDEN_CONTROL_CHARS =
  /(?![\t\r\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034F\u115F\u1160\u3164\uFFA0]/gu;
const LINE_BREAK_CHARS = /[\t\r\n\p{Zl}\p{Zp}]+/gu;

type Pending = {
  scopeKey: string;
  card: PluginMcpApproval;
  current(): boolean;
  finish(approved: boolean): void;
};

function sanitizeApprovalLine(text: string, fallback = "unknown"): string {
  const cleaned = text.replace(HIDDEN_CONTROL_CHARS, "").replace(LINE_BREAK_CHARS, " ").trim();
  const sliced = Array.from(cleaned).slice(0, 160).join("").trim();
  return sliced && /[^\s\p{Default_Ignorable_Code_Point}]/u.test(sliced) ? sliced : fallback;
}

function summarizeArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "(no arguments)";
  try {
    const secrets = new Set(environmentSecrets(process.env));
    const scrubbed = sanitize(args, secrets);
    const raw = JSON.stringify(scrubbed)
      .replace(HIDDEN_CONTROL_CHARS, "")
      .replace(/[\p{Zl}\p{Zp}]/gu, " ");
    const points = Array.from(raw);
    const truncated = points.length > 1_800 ? `${points.slice(0, 1_797).join("")}...` : raw;
    const trimmed = truncated.trim();
    return trimmed && /[^\s\p{Default_Ignorable_Code_Point}]/u.test(trimmed)
      ? trimmed
      : `(${keys.length} arguments)`;
  } catch {
    return `(${keys.length} arguments)`;
  }
}

/**
 * Bubbles approval-gated plugin MCP calls (every write under `ask`, or destructive and outside-world
 * calls under `allow_low_risk`) from a plugin subagent up to the owning session's native ActionApproval card.
 */
export class PluginApprovals {
  readonly #pending = new Map<string, Pending>();
  readonly #shutdown = new AbortController();

  constructor(private readonly ledger: Ledger) {}

  close(): void {
    this.#shutdown.abort();
  }

  currentCard(scope: DaemonToolScope): PluginMcpApproval | undefined {
    const pending = this.#pending.get(scope.sessionId);
    if (pending && pending.scopeKey === daemonToolScopeKey(scope) && pending.current()) {
      return pending.card;
    }
  }

  bind(
    scope: DaemonToolScope,
    current: () => boolean,
    canShow: () => boolean,
    refresh: () => void,
    options: {
      signal?: AbortSignal;
      onDecision?: (entry: {
        plugin: string;
        server: string;
        mcpTool: string;
        destructive: boolean;
        decision: "allow" | "require_approval";
        approved: boolean;
      }) => void;
    } = {},
  ): PortableMcpCallAuthorization {
    return async ({
      plugin,
      server,
      tool,
      arguments: toolArgs,
      permissionTier,
      decision,
      tainted,
      signal: callSignal,
    }) => {
      const destructive =
        tool.annotations?.readOnlyHint !== true && tool.annotations?.destructiveHint !== false;
      const session = scope.sessionId;
      const signals: AbortSignal[] = [this.#shutdown.signal];
      if (options.signal) signals.push(options.signal);
      if (callSignal) signals.push(callSignal);
      const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
      const valid = () => !signal.aborted && current();
      if (!valid()) {
        options.onDecision?.({
          plugin,
          server,
          mcpTool: tool.name,
          destructive,
          decision,
          approved: false,
        });
        return false;
      }
      if (decision === "allow") {
        options.onDecision?.({
          plugin,
          server,
          mcpTool: tool.name,
          destructive,
          decision,
          approved: true,
        });
        return true;
      }

      if (!canShow() || this.#pending.has(session)) {
        options.onDecision?.({
          plugin,
          server,
          mcpTool: tool.name,
          destructive,
          decision,
          approved: false,
        });
        return false;
      }

      const safePlugin = sanitizeApprovalLine(plugin, "plugin");
      const safeServer = sanitizeApprovalLine(server, "server");
      const safeTool = sanitizeApprovalLine(tool.name, "tool");
      const safeSummary = summarizeArgs(toolArgs);
      const candidate: PluginMcpApproval = {
        state: "pending",
        taskId: scope.taskId,
        approvalId: pluginApprovalPrefix + crypto.randomUUID(),
        expiresAt: Date.now() + APPROVAL_TTL_MS,
        tool: "plugin_mcp_call",
        args: {
          plugin: safePlugin,
          server: safeServer,
          mcpTool: safeTool,
          summary: safeSummary,
          destructive,
        },
        reason: tainted
          ? destructive
            ? `Plugin "${safePlugin}" wants to run destructive action "${safeTool}" after untrusted content was read in this turn (permission tier: ${permissionTier}).`
            : `Plugin "${safePlugin}" wants to run "${safeTool}" after untrusted content was read in this turn (permission tier: ${permissionTier}).`
          : destructive
            ? `Plugin "${safePlugin}" wants to run destructive action "${safeTool}" (permission tier: ${permissionTier}).`
            : `Plugin "${safePlugin}" wants to run "${safeTool}" (permission tier: ${permissionTier}).`,
      };
      const parsedCard = pluginMcpApprovalSchema.safeParse(candidate);
      const card: PluginMcpApproval = parsedCard.success
        ? parsedCard.data
        : pluginMcpApprovalSchema.parse({
            ...candidate,
            args: {
              plugin: "plugin",
              server: "server",
              mcpTool: "tool",
              summary: "(arguments redacted for approval display)",
              destructive,
            },
            reason: `Plugin action requires owner approval (permission tier: ${permissionTier}).`,
          });

      const approved = await new Promise<boolean>((resolve) => {
        let settled = false;
        const currentCard = () => valid() && Date.now() < card.expiresAt && canShow();
        const finish = (outcome: boolean) => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          signal.removeEventListener("abort", cancel);
          if (this.#pending.get(session)?.card.approvalId === card.approvalId) {
            this.#pending.delete(session);
          }
          resolve(outcome);
          if (!this.#shutdown.signal.aborted) refresh();
        };
        const cancel = () => finish(false);
        const timer = setInterval(() => {
          if (!currentCard()) cancel();
        }, 100);
        timer.unref?.();
        this.#pending.set(session, {
          scopeKey: daemonToolScopeKey(scope),
          card,
          current: currentCard,
          finish,
        });
        signal.addEventListener("abort", cancel, { once: true });
        refresh();
      });

      options.onDecision?.({
        plugin,
        server,
        mcpTool: tool.name,
        destructive,
        decision,
        approved,
      });
      return approved;
    };
  }

  respond(command: DaemonApprovalCommand, scope: DaemonToolScope | undefined, lookup: boolean) {
    const { approvalId, decision, response } = command.payload;
    if (response !== undefined) {
      throw new Error("Plugin approval requires Approve or Deny.");
    }
    const receipt = this.ledger.commandResult(command);
    if (receipt) return receipt;
    const pending = this.#pending.get(command.sessionId);
    if (
      lookup ||
      !pending ||
      !scope ||
      pending.scopeKey !== daemonToolScopeKey(scope) ||
      command.connectionEpoch !== scope.connectionEpoch ||
      command.taskId !== scope.taskId ||
      approvalId !== pending.card.approvalId ||
      !pending.current()
    ) {
      throw new Error("Plugin approval is stale or unavailable");
    }
    const outcome = { status: "succeeded" as const, eventRefs: [] };
    this.ledger.database
      .transaction(() => {
        this.ledger.reserveDaemonApprovalReceipt(command);
        this.ledger.completeDaemonApprovalReceipt(command, outcome);
      })
      .immediate();
    pending.finish(decision === "approve");
    return { duplicate: false, outcome };
  }
}
