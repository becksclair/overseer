import type { PluginMcpApproval } from "@overseer/protocol";
import {
  daemonToolScopeKey,
  type DaemonApprovalCommand,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import type { Ledger } from "./ledger.ts";
import type { PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";

export const pluginApprovalPrefix = "daemon:plugin:";

const APPROVAL_TTL_MS = 2 * 60_000;

type Pending = {
  scopeKey: string;
  card: PluginMcpApproval;
  current(): boolean;
  finish(approved: boolean): void;
};

function sanitizeApprovalLine(text: string): string {
  return (
    text
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 160) || "unknown"
  );
}

function summarizeArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "(no arguments)";
  try {
    const raw = JSON.stringify(args);
    return raw.length > 1_800 ? `${raw.slice(0, 1_797)}...` : raw;
  } catch {
    return `(${keys.length} arguments)`;
  }
}

/**
 * Bubbles approval-gated plugin MCP calls (under `ask` or destructive calls under `allow_low_risk`)
 * from a plugin subagent up to the owning session's native ActionApproval card.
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
    return async ({ plugin, server, tool, arguments: toolArgs, permissionTier, decision }) => {
      const destructive = tool.annotations?.destructiveHint === true;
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

      const session = scope.sessionId;
      const signal = options.signal
        ? AbortSignal.any([options.signal, this.#shutdown.signal])
        : this.#shutdown.signal;
      const valid = () => !signal.aborted && current();
      if (!valid() || !canShow() || this.#pending.has(session)) {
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

      const card: PluginMcpApproval = {
        state: "pending",
        taskId: scope.taskId,
        approvalId: pluginApprovalPrefix + crypto.randomUUID(),
        expiresAt: Date.now() + APPROVAL_TTL_MS,
        tool: "plugin_mcp_call",
        args: {
          plugin: sanitizeApprovalLine(plugin),
          server: sanitizeApprovalLine(server),
          mcpTool: sanitizeApprovalLine(tool.name),
          summary: summarizeArgs(toolArgs),
          destructive,
        },
        reason: destructive
          ? `Plugin "${plugin}" wants to run destructive action "${tool.name}" (permission tier: ${permissionTier}).`
          : `Plugin "${plugin}" wants to run "${tool.name}" (permission tier: ${permissionTier}).`,
      };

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
