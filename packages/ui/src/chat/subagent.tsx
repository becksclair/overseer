import { useEffect, useState } from "react";
import type { OperatorSubagent } from "@overseer/protocol";
import { activeSubagent } from "./model.ts";

const statuses: Record<OperatorSubagent["status"], string> = {
  pending: "Pending",
  idle: "Idle",
  running: "Working",
  waiting: "Waiting",
  completed: "Done",
  failed: "Failed",
  cancelled: "Stopped",
};

const providers: Record<string, string> = {
  codex: "Codex",
  claudeagent: "Claude",
  opencode: "OpenCode",
  cursor: "Cursor",
  antigravity: "Antigravity",
  grok: "Grok",
  kiro: "Kiro",
  muse: "Muse",
  pi: "Pi",
  fx: "FX",
};

function Elapsed({ start, end, live }: { start: string; end?: string; live: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const seconds = Math.floor(((end ? Date.parse(end) : now) - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const duration =
    hours > 0
      ? `${hours}h ${minutes % 60}m`
      : minutes > 0
        ? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`
        : `${seconds}s`;
  return (
    <span className="chat-agent-duration" aria-label={`Elapsed ${duration}`}>
      {duration}
    </span>
  );
}

export function SubagentRow({
  agent,
  parentEnded,
  tracking,
}: {
  agent: OperatorSubagent;
  parentEnded?: boolean;
  tracking: boolean;
}) {
  const active = activeSubagent(agent);
  const stale = active && (parentEnded || !tracking);
  const live = active && !stale && !agent.endedAt;
  const status = statuses[agent.status];
  const provider = agent.provider?.toLowerCase();
  const providerName = provider && (providers[provider] ?? agent.provider);
  const effort = agent.reasoningEffort;
  const modelLabel = agent.model?.replace(
    /^gpt-(\d+(?:\.\d+)+)-([a-z]+)$/,
    (_, version: string, family: string) =>
      `${version} ${family.charAt(0).toUpperCase()}${family.slice(1)}`,
  );
  const metadata = [
    modelLabel,
    effort === "xhigh" ? "Extra High" : effort && effort.charAt(0).toUpperCase() + effort.slice(1),
  ].filter(Boolean);
  const heading = (
    <>
      <strong>{agent.title}</strong>
      <span className="chat-agent-status">
        <span className="chat-agent-dot" aria-hidden="true" />
        {stale ? `Last seen ${status.toLowerCase()}` : status}
      </span>
      {agent.startedAt && (agent.endedAt || live) && (
        <Elapsed start={agent.startedAt} end={agent.endedAt} live={live} />
      )}
    </>
  );
  return (
    <li className="chat-agent-row" data-status={stale ? "untracked" : agent.status}>
      {provider || metadata.length ? (
        <details>
          <summary className="chat-agent-heading">{heading}</summary>
          <div className="chat-agent-metadata">
            {provider && (
              <span
                className="chat-provider-icon"
                data-provider={provider}
                role="img"
                aria-label={providerName}
                title={providerName}
              />
            )}
            {metadata.join(" · ")}
          </div>
        </details>
      ) : (
        <div className="chat-agent-heading">{heading}</div>
      )}
    </li>
  );
}
