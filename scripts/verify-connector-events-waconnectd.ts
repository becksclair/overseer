/**
 * End-to-end verification of Overseer's MCP connector event subscription pipeline against
 * the real `whatsapp-connector` daemon (`waconnectd`) in its isolated `t3` dev replay fixture.
 *
 * Builds `waconnectd` and `waconnectctl` from WHATSAPP_CONNECTOR_REPO, starts the loopback
 * fixture with `--events-allow-loopback`, and exercises the real Overseer control service,
 * ConnectorEventManager, signed Standard Webhooks ingress, ConnectorEventDispatcher read-only
 * hydration through PortableMcpPool, and WatchRulesBroker delivery.
 *
 * Usage: bun run scripts/verify-connector-events-waconnectd.ts
 */
import {
  recordWhatsApp,
  whatsappUpdates,
  whatsappUnread,
  type WhatsAppRead,
} from "../apps/control/src/whatsapp-awareness.ts";
import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorResult,
  OperatorToolBinding,
} from "../packages/operator-contract/src/index.ts";
import type { BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import {
  connectorEventSubscriptionSummarySchema,
  connectorEventsSnapshotSchema,
} from "../packages/protocol/src/index.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { ConnectorEventDispatcher } from "../apps/control/src/connector-event-dispatcher.ts";
import { ConnectorEventManager } from "../apps/control/src/connector-event-manager.ts";
import type { ConnectorEventSubscriptionRecord } from "../apps/control/src/connector-event-store.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { scrubEventErrorText } from "../apps/control/src/portable-mcp-events.ts";
import { PortableMcpGrants } from "../apps/control/src/portable-mcp-grants.ts";
import { PortableMcpPool } from "../apps/control/src/portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "../apps/control/src/portable-mcp-target.ts";
import { createControlService, reserveControlListener } from "../apps/control/src/service.ts";
import {
  generateWebhookSecret,
  signStandardWebhook,
} from "../apps/control/src/standard-webhooks.ts";
import { WatchRuleStore } from "../apps/control/src/watch-rule-store.ts";
import { WatchRulesBroker, type WatchEventRecord } from "../apps/control/src/watch-rules.ts";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_REPO = join(homedir(), "projects", "whatsapp-connector");
const PYTHON = "python3";
const PLUGIN = "whatsapp";
const SERVER = "waconnectd";
const FEED_CHAT_JID = "12025550164@s.whatsapp.net";
const SENDER = "12025550164:0@s.whatsapp.net";
const SYNTHETIC_TEXT_1 = "Synthetic Overseer E2E message one.";
const SYNTHETIC_TEXT_2 = "Synthetic message after unsubscribe.";
const SYNTHETIC_ID_1 = "3EB0WAFEEDE2E001";
const SYNTHETIC_ID_2 = "3EB0WAFEEDE2E002";
const HYDRATED_TITLE = "WhatsApp hydration verified";
const HYDRATED_SUMMARY = "Synthetic message delivered and read through waconnectd.";
const MODEL: { instanceId: string; model: string; options: [] } = {
  instanceId: "verification-fixture",
  model: "deterministic-hydration",
  options: [],
};
const FEED_DEBOUNCE_WAIT_MS = 8_000;
const DELIVERY_TIMEOUT_MS = 60_000;
const FIXTURE_READY_TIMEOUT_MS = 60_000;

const knownSecrets = new Set<string>();

function registerSecret(value: string | null | undefined): void {
  if (value && value.length > 0) knownSecrets.add(value);
}

function scrub(text: string): string {
  let out = text;
  for (const secret of knownSecrets) out = scrubEventErrorText(out, secret);
  return scrubEventErrorText(out)
    .replace(/whsec_[A-Za-z0-9+/=_-]+/g, "whsec_[redacted]")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type CommandResult = { exitCode: number; stdout: string; stderr: string };

const activeCommands = new Set<ReturnType<typeof Bun.spawn>>();

async function runCommand(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const proc = Bun.spawn(args, {
    cwd: options.cwd ?? ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  activeCommands.add(proc);
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGTERM");
        } catch {
          // Process already exited.
        }
        killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }, 3_000);
        killTimer.unref?.();
      }, options.timeoutMs)
    : undefined;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`Command timed out after ${options.timeoutMs}ms: ${basename(args[0] ?? "")}`);
    }
    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    activeCommands.delete(proc);
  }
}

type FixtureInfo = {
  runDir: string;
  mcpUrl: string;
  chatId: string;
  agentId: string;
  daemonVersion: string | null;
};

function parseFixtureInfo(line: string): FixtureInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error("waconnectd fixture emitted invalid readiness JSON.");
  }
  invariant(isRecord(parsed), "waconnectd fixture readiness payload was not a JSON object.");
  const runDir = parsed.run_dir;
  const mcpUrl = parsed.mcp_url;
  const chatId = parsed.chat_id;
  const agentId = parsed.agent_id;
  invariant(
    typeof runDir === "string" && basename(runDir).startsWith("wa-draft-replay-"),
    "waconnectd fixture readiness payload is missing a valid run_dir.",
  );
  invariant(
    typeof mcpUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(mcpUrl),
    "waconnectd fixture MCP URL is not an ephemeral loopback endpoint.",
  );
  invariant(
    typeof chatId === "string" && chatId.length > 0,
    "waconnectd fixture readiness payload is missing chat_id.",
  );
  invariant(
    typeof agentId === "string" && agentId.length > 0,
    "waconnectd fixture readiness payload is missing agent_id.",
  );
  return {
    runDir,
    mcpUrl,
    chatId,
    agentId,
    daemonVersion: typeof parsed.daemon_version === "string" ? parsed.daemon_version : null,
  };
}

async function readFirstLine(
  stream: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Timed out waiting for waconnectd fixture readiness.")),
      timeoutMs,
    );
  });
  try {
    for (;;) {
      const step = await Promise.race([reader.read(), timeout]);
      if (step.done) throw new Error("waconnectd fixture exited before reporting readiness.");
      buffer += decoder.decode(step.value, { stream: true });
      const newline = buffer.indexOf("\n");
      if (newline >= 0) return buffer.slice(0, newline).replace(/\r$/, "");
    }
  } finally {
    if (timer) clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // Timed out with a pending read; the caller stops the fixture process.
    }
  }
}

async function waitForProcessExit(
  proc: ReturnType<typeof Bun.spawn>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((settle) => {
    timer = setTimeout(() => settle(false), timeoutMs);
  });
  try {
    return await Promise.race([proc.exited.then(() => true), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await Bun.sleep(50);
  }
  return !pidAlive(pid);
}

function readDaemonPid(runDir: string): number | undefined {
  try {
    const raw = readFileSync(join(runDir, "data", "control.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid)) {
      return parsed.pid;
    }
  } catch {
    // Discovery file may already be gone.
  }
  return undefined;
}

function writeWhatsappPlugin(pluginsRoot: string, mcpUrl: string, bearerToken: string): void {
  const dir = join(pluginsRoot, PLUGIN);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: PLUGIN,
      version: "1.0.0",
      description: "Temporary WhatsApp connector plugin for event verification.",
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SERVER]: {
          type: "streamable-http",
          url: mcpUrl,
          headers: { Authorization: `Bearer ${bearerToken}` },
        },
      },
    }),
    { mode: 0o600 },
  );
  chmodSync(join(dir, ".claude-plugin"), 0o700);
  chmodSync(dir, 0o700);
}

type FakeBrainInvocation = {
  systemPrompt: string;
  prompt: string;
  maxTurns: number | undefined;
};

type FakeBrainObservation = {
  toolNames: string[];
  toolResult: unknown;
};

function createDeterministicHydrationBrain(params: { chatId: string; expectedText: string }): {
  brain: Pick<BrainOperatorManager, "createSubagent" | "discard">;
  created: string[];
  discarded: string[];
  invocations: FakeBrainInvocation[];
  observations: FakeBrainObservation[];
} {
  const created: string[] = [];
  const discarded: string[] = [];
  const invocations: FakeBrainInvocation[] = [];
  const observations: FakeBrainObservation[] = [];

  const brain: Pick<BrainOperatorManager, "createSubagent" | "discard"> = {
    async createSubagent(agentId, model, systemPrompt, options = {}) {
      created.push(agentId);
      const threadId = `subagent:${agentId}`;
      const eventQueue: OperatorEvent[] = [];
      let wake: (() => void) | undefined;
      let ended = false;
      const push = (event?: OperatorEvent) => {
        if (event) eventQueue.push(event);
        const resolveWake = wake;
        wake = undefined;
        resolveWake?.();
      };
      const onSignalAbort = () => {
        ended = true;
        push();
      };
      const operator: OperatorContract = {
        target: { projectId: "brain", threadId, model },
        async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
          if (signal) {
            if (signal.aborted) ended = true;
            else signal.addEventListener("abort", onSignalAbort, { once: true });
          }
          return (async function* () {
            try {
              for (;;) {
                const next = eventQueue.shift();
                if (next) {
                  yield next;
                  continue;
                }
                if (ended || signal?.aborted) return;
                await new Promise<void>((resolveWake) => {
                  wake = resolveWake;
                });
              }
            } finally {
              signal?.removeEventListener("abort", onSignalAbort);
            }
          })();
        },
        async dispatch(
          action: OperatorAction,
          context?: OperatorDispatchContext,
        ): Promise<OperatorResult> {
          if (action.kind === "abort") {
            ended = true;
            push({ kind: "cancelled", eventId: `ev-cancel-${agentId}`, threadId });
            return { kind: "accepted", commandId: action.commandId };
          }
          if (action.kind !== "prompt") {
            return { kind: "accepted", commandId: action.commandId };
          }

          const binding: OperatorToolBinding | undefined = context?.tools;
          invocations.push({
            systemPrompt,
            prompt: action.text,
            maxTurns: options.maxTurns,
          });

          void (async () => {
            try {
              invariant(binding, "Hydration subagent received no read-only tool binding.");
              const toolNames = binding.tools.map((tool) => tool.name);
              invariant(
                toolNames.includes("read_messages"),
                "Hydration tool binding did not expose read_messages.",
              );
              invariant(
                !toolNames.includes("send_message") && !toolNames.includes("prepare_draft"),
                "Hydration tool binding exposed a mutating tool.",
              );
              const deniedMutate: unknown = await binding.invoke(
                "send_message",
                { chat_id: params.chatId, text: "blocked" },
                { toolCallId: `tc-deny-${agentId}` },
              );
              invariant(
                isRecord(deniedMutate) && deniedMutate.kind === "denied",
                "Hydration tool binding failed to deny a mutating tool invocation.",
              );
              const toolResult: unknown = await binding.invoke(
                "read_messages",
                { chat_id: params.chatId, limit: 10 },
                { toolCallId: `tc-${agentId}` },
              );
              observations.push({ toolNames, toolResult });
              invariant(
                isRecord(toolResult) && toolResult.kind === "untrusted",
                "read_messages result was not wrapped as untrusted data.",
              );
              invariant(
                isRecord(toolResult.data) && toolResult.data.isError === false,
                "read_messages returned an error result.",
              );
              invariant(
                typeof toolResult.data.content === "string" &&
                  toolResult.data.content.includes(params.expectedText),
                "read_messages result did not include the fed synthetic message.",
              );
              push({
                kind: "assistant-text",
                eventId: `ev-text-${agentId}`,
                threadId,
                messageID: `msg-${agentId}`,
                text: JSON.stringify({ title: HYDRATED_TITLE, summary: HYDRATED_SUMMARY }),
                finalized: true,
              });
              push({ kind: "completed", eventId: `ev-done-${agentId}`, threadId });
            } catch (error) {
              push({
                kind: "failed",
                eventId: `ev-fail-${agentId}`,
                threadId,
                message: error instanceof Error ? error.message : String(error),
              });
            } finally {
              ended = true;
              push();
            }
          })();

          return { kind: "accepted", commandId: action.commandId };
        },
        async reconcile() {
          return undefined;
        },
      };
      return operator;
    },
    async discard(operator: OperatorContract) {
      discarded.push(operator.target.threadId.replace(/^subagent:/, ""));
    },
  };

  return { brain, created, discarded, invocations, observations };
}

type HttpResult = { status: number; body: unknown; text: string };

async function requestJson(url: string, init: RequestInit = {}): Promise<HttpResult> {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body, text };
}

async function postJson(url: string, value: unknown): Promise<HttpResult> {
  return requestJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

function errorCodeFrom(body: unknown): string {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.code === "string") {
    return body.error.code;
  }
  return "unknown";
}

function chatActivityEnvelope(eventId: string, chatId: string, nowSec: number): string {
  return JSON.stringify({
    eventId,
    name: "whatsapp.chat_activity",
    timestamp: new Date(nowSec * 1000).toISOString(),
    data: { chat_id: chatId, chat_kind: "direct", kinds: ["message"] },
    cursor: null,
  });
}

async function postSignedWebhook(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<HttpResult> {
  return requestJson(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

async function waitForCondition(
  description: string,
  predicate: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

type DaemonAuditRow = {
  event: string;
  tool: string | null;
  result: string;
  namedChat: boolean | null;
};

type DaemonReceiptSummary = {
  allowEventSubscriptions: boolean;
  audit: DaemonAuditRow[];
  agentActiveSubscriptions: number[];
};

function parseDaemonReceipt(raw: string): DaemonReceiptSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("waconnectctl receipt did not return JSON.");
  }
  invariant(isRecord(parsed), "waconnectctl receipt was not a JSON object.");
  invariant(Array.isArray(parsed.audit), "waconnectctl receipt is missing its audit array.");
  const audit = parsed.audit.map((row): DaemonAuditRow => {
    invariant(isRecord(row), "waconnectctl receipt contained a non-object audit row.");
    return {
      event: typeof row.event === "string" ? row.event : "",
      tool: typeof row.tool === "string" ? row.tool : null,
      result: typeof row.result === "string" ? row.result : "",
      namedChat: typeof row.named_chat === "boolean" ? row.named_chat : null,
    };
  });
  const agentActiveSubscriptions: number[] = [];
  if (Array.isArray(parsed.agents)) {
    for (const agent of parsed.agents) {
      if (isRecord(agent) && typeof agent.active_subscriptions === "number") {
        agentActiveSubscriptions.push(agent.active_subscriptions);
      }
    }
  }
  return {
    allowEventSubscriptions: parsed.allow_event_subscriptions === true,
    audit,
    agentActiveSubscriptions,
  };
}

type ResourceState = {
  repo?: string;
  fixtureProc?: ReturnType<typeof Bun.spawn>;
  fixtureStderr?: Promise<string>;
  runDir?: string;
  daemonPids: Set<number>;
  waconnectdBinary?: string;
  listener?: ReturnType<typeof reserveControlListener>;
  service?: ReturnType<typeof createControlService>;
  dispatcher?: ConnectorEventDispatcher;
  manager?: ConnectorEventManager;
  pool?: PortableMcpPool;
  ledger?: Ledger;
};

type CleanupReport = {
  supervisorExited: boolean;
  daemonExited: boolean;
  fixtureRunDirRemoved: boolean;
  tempDirRemoved: boolean;
  strayProcesses: number;
  issues: string[];
};

async function closeStep(
  label: string,
  fn: () => Promise<void> | void,
  issues: string[],
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    issues.push(
      `${label} failed: ${scrub(error instanceof Error ? error.message : String(error))}`,
    );
  }
}

function signalProcessGroupOrPid(pid: number, signal: NodeJS.Signals): void {
  // draft-replay.py calls os.setpgid(0, 0), placing itself and waconnectd in a dedicated PGID.
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to signaling the PID directly if it never created its own process group.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

async function cleanupResources(state: ResourceState, tempDir: string): Promise<CleanupReport> {
  const issues: string[] = [];

  for (const proc of activeCommands) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // Already exited.
    }
  }

  if (state.dispatcher) {
    await closeStep("dispatcher close", () => state.dispatcher!.close(), issues);
  }
  if (state.manager) {
    await closeStep("manager close", () => state.manager!.close(), issues);
  }
  if (state.service) {
    await closeStep("service close", () => state.service!.close(), issues);
  } else if (state.listener) {
    await closeStep("listener stop", () => state.listener!.stop(true), issues);
  }
  if (state.pool) {
    await closeStep("pool close", () => state.pool!.close(), issues);
  }
  if (state.ledger) {
    await closeStep("ledger close", () => state.ledger!.close(), issues);
  }

  const daemonPids = new Set(state.daemonPids);
  if (state.runDir) {
    try {
      const pid = readDaemonPid(state.runDir);
      if (pid !== undefined) daemonPids.add(pid);
    } catch {
      // Best-effort PID lookup during teardown.
    }
  }

  if (state.repo && state.runDir && existsSync(state.runDir)) {
    await runCommand(
      [PYTHON, join(state.repo, "scripts", "draft-replay.py"), "stop", state.runDir],
      { cwd: state.repo, timeoutMs: 15_000 },
    ).catch(() => undefined);
  }

  let supervisorExited = true;
  if (state.fixtureProc && state.fixtureProc.exitCode === null) {
    signalProcessGroupOrPid(state.fixtureProc.pid, "SIGTERM");
    const exited = await waitForProcessExit(state.fixtureProc, 15_000);
    if (!exited) {
      signalProcessGroupOrPid(state.fixtureProc.pid, "SIGKILL");
      supervisorExited = await waitForProcessExit(state.fixtureProc, 5_000);
      if (!supervisorExited) issues.push("fixture supervisor did not exit after SIGKILL");
    }
  }
  if (state.fixtureStderr) {
    await Promise.race([
      state.fixtureStderr.catch(() => undefined),
      Bun.sleep(2_000).then(() => undefined),
    ]);
  }

  let daemonExited = true;
  for (const pid of daemonPids) {
    let alive = false;
    try {
      alive = pidAlive(pid);
    } catch {
      alive = false;
    }
    if (!alive) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    if (!(await waitForPidExit(pid, 5_000))) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      if (!(await waitForPidExit(pid, 3_000))) {
        daemonExited = false;
        issues.push(`waconnectd pid ${pid} was still running after SIGKILL`);
      }
    }
  }

  let fixtureRunDirRemoved = true;
  if (state.runDir) {
    try {
      if (existsSync(state.runDir) && basename(state.runDir).startsWith("wa-draft-replay-")) {
        rmSync(state.runDir, { recursive: true, force: true });
      }
      fixtureRunDirRemoved = !existsSync(state.runDir);
    } catch (error) {
      fixtureRunDirRemoved = false;
      issues.push(
        `fixture run dir cleanup failed: ${scrub(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  let strayProcesses = 0;
  if (state.waconnectdBinary) {
    try {
      const binaryPath = existsSync(state.waconnectdBinary)
        ? realpathSync(state.waconnectdBinary)
        : state.waconnectdBinary;
      const pgrep = await runCommand(["pgrep", "-f", binaryPath], {
        cwd: ROOT,
        timeoutMs: 5_000,
      }).catch(() => undefined);
      if (pgrep && pgrep.exitCode === 0) {
        strayProcesses = pgrep.stdout
          .split(/\s+/)
          .map((entry) => Number(entry))
          .filter((entry) => Number.isSafeInteger(entry) && entry > 0).length;
        if (strayProcesses > 0) issues.push(`found ${strayProcesses} stray waconnectd process(es)`);
      }
    } catch (error) {
      issues.push(
        `stray process check failed: ${scrub(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  let tempDirRemoved = false;
  try {
    rmSync(tempDir, { recursive: true, force: true });
    tempDirRemoved = !existsSync(tempDir);
    if (!tempDirRemoved) issues.push("temporary directory was not removed");
  } catch (error) {
    issues.push(
      `tempDir cleanup failed: ${scrub(error instanceof Error ? error.message : String(error))}`,
    );
  }

  return {
    supervisorExited,
    daemonExited,
    fixtureRunDirRemoved,
    tempDirRemoved,
    strayProcesses,
    issues,
  };
}

async function feedFixture(params: {
  repo: string;
  runDir: string;
  tempDir: string;
  fileName: string;
  messageId: string;
  text: string;
  label: string;
  daemonPids: Set<number>;
}): Promise<void> {
  const feedPath = join(params.tempDir, params.fileName);
  writeFileSync(feedPath, feedRecords(params.messageId, params.text), { mode: 0o600 });
  const result = await runCommand(
    [PYTHON, join(params.repo, "scripts", "draft-replay.py"), "feed", params.runDir, feedPath],
    { cwd: params.repo, timeoutMs: 180_000 },
  );
  invariant(
    result.exitCode === 0,
    `${params.label} fixture feed failed: ${scrub(result.stderr || result.stdout).slice(0, 500)}`,
  );
  try {
    const feedInfo: unknown = JSON.parse(result.stdout);
    if (isRecord(feedInfo) && typeof feedInfo.daemon_pid === "number") {
      params.daemonPids.add(feedInfo.daemon_pid);
    }
  } catch {
    // Feed success already carries the exit status; daemon pid is also in control.json.
  }
}

function feedRecords(id: string, text: string): string {
  return JSON.stringify([
    {
      type: "text",
      chat: FEED_CHAT_JID,
      sender: SENDER,
      id,
      text,
      push_name: "Replay Fixture",
    },
  ]);
}

async function main(): Promise<void> {
  const repo = resolve(process.env.WHATSAPP_CONNECTOR_REPO?.trim() || DEFAULT_REPO);
  const tempDir = mkdtempSync(join(tmpdir(), "overseer-waconnectd-e2e-"));
  const state: ResourceState = { repo, daemonPids: new Set() };
  let summary: Record<string, unknown> | undefined;
  let failure: unknown;
  let cleanup: CleanupReport | undefined;
  let cleanupPromise: Promise<CleanupReport> | undefined;
  const cleanupOnce = (): Promise<CleanupReport> => {
    cleanupPromise ??= cleanupResources(state, tempDir);
    return cleanupPromise;
  };
  let signalHandled = false;
  const handleSignal = (signal: "SIGINT" | "SIGTERM") => {
    if (signalHandled) return;
    signalHandled = true;
    const code = signal === "SIGINT" ? 130 : 143;
    void cleanupOnce().finally(() => {
      process.exit(code);
    });
  };
  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  try {
    chmodSync(tempDir, 0o700);
    const daemonDir = join(repo, "daemon");
    invariant(existsSync(daemonDir), `WHATSAPP_CONNECTOR_REPO has no daemon directory: ${repo}`);
    const waconnectdBinary = join(tempDir, "waconnectd");
    const waconnectctlBinary = join(tempDir, "waconnectctl");
    state.waconnectdBinary = waconnectdBinary;

    const buildDaemon = await runCommand(
      ["go", "build", "-o", waconnectdBinary, "./cmd/waconnectd"],
      { cwd: daemonDir },
    );
    invariant(
      buildDaemon.exitCode === 0,
      `Building waconnectd failed: ${scrub(buildDaemon.stderr || buildDaemon.stdout).slice(0, 500)}`,
    );
    const buildCtl = await runCommand(
      ["go", "build", "-o", waconnectctlBinary, "./cmd/waconnectctl"],
      { cwd: daemonDir },
    );
    invariant(
      buildCtl.exitCode === 0,
      `Building waconnectctl failed: ${scrub(buildCtl.stderr || buildCtl.stdout).slice(0, 500)}`,
    );

    const fixtureProc = Bun.spawn(
      [
        PYTHON,
        join(repo, "scripts", "draft-replay.py"),
        "start",
        "t3",
        "--daemon",
        waconnectdBinary,
        "--events-allow-loopback",
      ],
      {
        cwd: repo,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      },
    );
    state.fixtureProc = fixtureProc;
    const stderrPromise = new Response(fixtureProc.stderr).text();
    state.fixtureStderr = stderrPromise;

    let readyLine: string;
    try {
      readyLine = await readFirstLine(fixtureProc.stdout, FIXTURE_READY_TIMEOUT_MS);
    } catch (error) {
      try {
        fixtureProc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      await waitForProcessExit(fixtureProc, 5_000).catch(() => false);
      const stderr = await Promise.race([stderrPromise, Bun.sleep(1_000).then(() => "")]);
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} ${scrub(stderr).slice(0, 500)}`,
        { cause: error },
      );
    }
    const fixture = parseFixtureInfo(readyLine);
    state.runDir = fixture.runDir;

    const bearerToken = readFileSync(join(fixture.runDir, "t3-credential"), "utf8").trim();
    invariant(bearerToken.length > 0, "Fixture t3-credential was empty.");
    registerSecret(bearerToken);

    const pluginsRoot = join(tempDir, "plugins");
    const stateDirectory = join(tempDir, "plugin-state");
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    writeWhatsappPlugin(pluginsRoot, fixture.mcpUrl, bearerToken);

    const ledger = new Ledger(join(tempDir, "ledger.sqlite"));
    state.ledger = ledger;
    const grants = new PortableMcpGrants(ledger.database);
    ledger.plugins.upsertInstallation({
      plugin: PLUGIN,
      enabled: true,
      permissionTier: "allow_low_risk",
    });
    const resolvedTarget = await resolvePortableMcpTarget(
      { plugin: PLUGIN, server: SERVER },
      stateDirectory,
      [pluginsRoot],
    );
    grants.enable({ plugin: PLUGIN, server: SERVER }, resolvedTarget.revision);

    const pool = new PortableMcpPool({
      grants,
      stateStore: ledger.plugins,
      stateDirectory,
      roots: [pluginsRoot],
      eventCache: ledger.connectorEvents,
    });
    state.pool = pool;

    const listener = reserveControlListener({ hostname: "127.0.0.1", port: 0 });
    state.listener = listener;
    const origin = `http://127.0.0.1:${listener.port}`;

    const delivered: WatchEventRecord[] = [];
    const watchRules = new WatchRulesBroker({
      store: new WatchRuleStore(ledger.database),
      readOnlyConnectorLaneAvailable: true,
      coalesceWindowSeconds: 0,
      onDeliver: (event) => {
        delivered.push(event);
      },
    });

    const fakeBrain = createDeterministicHydrationBrain({
      chatId: fixture.chatId,
      expectedText: SYNTHETIC_TEXT_1,
    });
    const dispatcherErrors: unknown[] = [];
    const dispatcher = new ConnectorEventDispatcher({
      store: ledger.connectorEvents,
      pool,
      watchRules,
      brain: fakeBrain.brain,
      resolveModel: () => MODEL,
      pluginsRoots: [pluginsRoot],
      hydrationTimeoutMs: 20_000,
      onError: (error) => dispatcherErrors.push(error),
    });
    state.dispatcher = dispatcher;

    const managerErrors: unknown[] = [];
    let eventNotifications = 0;
    const manager = new ConnectorEventManager({
      store: ledger.connectorEvents,
      pool,
      stateStore: ledger.plugins,
      pluginsRoots: [pluginsRoot],
      eventsOrigin: origin,
      allowLoopback: true,
      onEventReceived: (receipt, subscription) => {
        eventNotifications += 1;
        return dispatcher.dispatchReceipt(receipt, subscription);
      },
      onError: (error) => managerErrors.push(error),
    });
    state.manager = manager;
    manager.start();

    const service = createControlService({
      ledger,
      listener,
      hostname: "127.0.0.1",
      port: listener.port,
      connectorEvents: manager,
      authenticate: () => true,
    });
    state.service = service;

    const refresh = await postJson(`${origin}/v1/plugins/events/refresh`, {
      plugin: PLUGIN,
      server: SERVER,
    });
    invariant(
      refresh.status === 200,
      `Discovery refresh returned HTTP ${refresh.status} (${errorCodeFrom(refresh.body)}).`,
    );
    const refreshed = connectorEventsSnapshotSchema.parse(refresh.body);
    const catalog = refreshed.catalogs.find(
      (entry) => entry.plugin === PLUGIN && entry.server === SERVER,
    );
    invariant(catalog, "Discovery refresh did not cache the whatsapp/waconnectd event catalog.");
    const discoveredEvents = catalog.events.map((event) => event.name).toSorted();
    for (const expected of ["whatsapp.chat_activity", "whatsapp.send_failed"]) {
      invariant(
        discoveredEvents.includes(expected),
        `Discovery did not return ${expected} from waconnectd (got ${discoveredEvents.join(", ")}).`,
      );
    }

    const subscribe = await postJson(`${origin}/v1/plugins/events/subscriptions`, {
      plugin: PLUGIN,
      server: SERVER,
      eventName: "whatsapp.chat_activity",
      arguments: { chat_id: fixture.chatId },
      hydrationMode: "read_only_summary",
      deliveryAction: "badge",
      instructions: "Summarize the latest WhatsApp activity.",
    });
    invariant(
      subscribe.status === 201,
      `Subscription create returned HTTP ${subscribe.status} (${errorCodeFrom(subscribe.body)}).`,
    );
    const subscription = connectorEventSubscriptionSummarySchema.parse(subscribe.body);
    invariant(
      subscription.state === "active",
      `Subscription did not activate after verification (state: ${subscription.state}).`,
    );
    invariant(
      subscription.remoteSubscriptionId !== null,
      "Active subscription has no remote waconnectd subscription id.",
    );
    const record: ConnectorEventSubscriptionRecord | undefined =
      ledger.connectorEvents.getSubscription(subscription.id);
    invariant(record, "Activated subscription was not persisted in the Overseer ledger.");
    registerSecret(record.secret);
    registerSecret(record.callbackToken);
    invariant(
      record.callbackUrl.startsWith(`${origin}/v1/plugins/events/webhook/`),
      "Callback URL does not use the configured loopback events origin.",
    );

    const snapshotResponse = await requestJson(`${origin}/v1/plugins/events`);
    invariant(
      snapshotResponse.status === 200,
      `GET /v1/plugins/events returned HTTP ${snapshotResponse.status}.`,
    );
    const snapshot = connectorEventsSnapshotSchema.parse(snapshotResponse.body);
    invariant(snapshot.configured, "Connector events snapshot reports configured=false.");
    invariant(snapshot.eventsOrigin === origin, "Connector events snapshot origin mismatch.");
    invariant(snapshot.allowLoopback, "Connector events snapshot allowLoopback=false.");
    invariant(snapshot.subscriptions.length === 1, "Snapshot did not include one subscription.");
    const serializedSnapshot = JSON.stringify(snapshot);
    invariant(
      !subscribe.text.includes(record.secret) &&
        !subscribe.text.includes(record.callbackToken) &&
        !subscribe.text.includes(record.callbackUrl) &&
        !subscribe.text.includes("whsec_"),
      "Subscription response leaked webhook secret, callback token, or callback URL.",
    );
    invariant(
      !serializedSnapshot.includes(record.secret) &&
        !serializedSnapshot.includes(record.callbackToken) &&
        !serializedSnapshot.includes(record.callbackUrl) &&
        !serializedSnapshot.includes("whsec_"),
      "Snapshot leaked webhook secret, callback token, or callback URL.",
    );

    await feedFixture({
      repo,
      runDir: fixture.runDir,
      tempDir,
      fileName: "feed-1.json",
      messageId: SYNTHETIC_ID_1,
      text: SYNTHETIC_TEXT_1,
      label: "First",
      daemonPids: state.daemonPids,
    });

    await waitForCondition(
      "waconnectd webhook delivery, read-only hydration, and WatchRulesBroker dispatch",
      () => {
        const receipt = ledger.connectorEvents.listReceiptsForSubscription(subscription.id)[0];
        return (
          receipt?.dispatchState === "dispatched" &&
          delivered.length === 1 &&
          fakeBrain.invocations.length === 1
        );
      },
      DELIVERY_TIMEOUT_MS,
    );

    const receipt = ledger.connectorEvents.listReceiptsForSubscription(subscription.id)[0];
    invariant(receipt, "Delivered webhook receipt was not stored.");
    invariant(receipt.dispatchState === "dispatched", "Webhook receipt did not settle dispatched.");
    invariant(receipt.dispatchError === null, "Dispatched receipt carries a dispatch error.");
    const receiptPayloadName = isRecord(receipt.payload) ? receipt.payload.name : undefined;
    invariant(
      receiptPayloadName === "whatsapp.chat_activity",
      "Stored receipt payload is not whatsapp.chat_activity.",
    );
    invariant(
      managerErrors.length === 0,
      `ConnectorEventManager reported ${managerErrors.length} error(s): ${scrub(
        managerErrors[0] instanceof Error
          ? managerErrors[0].message
          : String(managerErrors[0] ?? ""),
      )}`,
    );
    invariant(
      dispatcherErrors.length === 0,
      `ConnectorEventDispatcher reported ${dispatcherErrors.length} error(s): ${scrub(
        dispatcherErrors[0] instanceof Error
          ? dispatcherErrors[0].message
          : String(dispatcherErrors[0] ?? ""),
      )}`,
    );

    const read: WhatsAppRead = async (tool, args, signal) => {
      const result = await pool.callReadOnlyTool({ plugin: PLUGIN, server: SERVER }, tool, args, {
        signal,
      });
      invariant(!result.isError, "Native WhatsApp read failed: " + tool);
      return result.data;
    };
    const activity =
      (await whatsappUpdates(
        read,
        { chat_id: fixture.chatId, chat_kind: "direct", kinds: ["message"] },
        new Date().toISOString(),
        AbortSignal.timeout(10000),
      )) ?? [];
    invariant(
      activity.some((row) => row.summary.includes(SYNTHETIC_TEXT_1)),
      "Live activity omitted the fixture DM",
    );
    const first = activity.find((row) => row.summary.includes(SYNTHETIC_TEXT_1))!;
    recordWhatsApp(
      ledger,
      {
        ...first,
        key: "later-observation",
        time: new Date(Date.parse(first.time) + 60000).toISOString(),
      },
      false,
    );
    const delayed = await whatsappUpdates(
      read,
      { chat_id: fixture.chatId, chat_kind: "direct", kinds: ["message"] },
      new Date().toISOString(),
      AbortSignal.timeout(10000),
      undefined,
      ledger,
    );
    invariant(
      delayed?.some((row) => row.key === first.key),
      "Out-of-order fixture DM missed behind watermark",
    );
    const startup = await whatsappUnread(read, undefined, (e) => {
      throw e;
    });
    invariant(
      startup.completed && startup.items.some(({ text }) => text.includes(SYNTHETIC_TEXT_1)),
      "Ambient omitted the fixture DM",
    );
    const invocation = fakeBrain.invocations[0];
    invariant(invocation, "Hydration subagent recorded no prompt invocation.");
    invariant(
      /<untrusted_data_[a-f0-9]+\s+source="connector-webhook">/.test(invocation.prompt),
      "Hydration prompt did not wrap webhook payload in ADR 0003 Layer 1 nonce fence.",
    );

    const deliveredEvent = delivered[0];
    invariant(deliveredEvent, "WatchRulesBroker delivered no event.");
    invariant(deliveredEvent.source === "connector", "Watch event source is not connector.");
    invariant(
      deliveredEvent.kind === "whatsapp.chat_activity",
      `Watch event kind mismatch: ${deliveredEvent.kind}.`,
    );
    invariant(deliveredEvent.delivery === "badge", "Watch event delivery action is not badge.");
    invariant(
      deliveredEvent.title === HYDRATED_TITLE && deliveredEvent.summary === HYDRATED_SUMMARY,
      "Watch event was not hydrated from read_messages output.",
    );
    invariant(
      fakeBrain.created.length === 1 && fakeBrain.discarded.length === 1,
      "Hydration subagent was not created and discarded exactly once.",
    );
    const observation = fakeBrain.observations[0];
    invariant(observation, "Hydration did not record a read_messages observation.");
    invariant(
      observation.toolNames.includes("read_messages"),
      `Unexpected hydration tool surface: ${observation.toolNames.join(", ")}.`,
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const badBody = chatActivityEnvelope("evt_bad_signature", fixture.chatId, nowSec);
    const badSignatureHeaders = signStandardWebhook({
      id: "evt_bad_signature",
      timestampSec: nowSec,
      body: badBody,
      secrets: [generateWebhookSecret()],
    });
    const badSignature = await postSignedWebhook(record.callbackUrl, badBody, badSignatureHeaders);
    invariant(
      badSignature.status === 401,
      `Bad HMAC signature expected HTTP 401, got ${badSignature.status}.`,
    );
    invariant(
      errorCodeFrom(badSignature.body) === "unauthorized",
      "Bad HMAC signature response was not unauthorized.",
    );

    const staleBody = chatActivityEnvelope("evt_stale_timestamp", fixture.chatId, nowSec - 600);
    const staleHeaders = signStandardWebhook({
      id: "evt_stale_timestamp",
      timestampSec: nowSec - 600,
      body: staleBody,
      secrets: [record.secret],
    });
    const staleTimestamp = await postSignedWebhook(record.callbackUrl, staleBody, staleHeaders);
    invariant(
      staleTimestamp.status === 401,
      `Stale webhook timestamp expected HTTP 401, got ${staleTimestamp.status}.`,
    );
    invariant(
      errorCodeFrom(staleTimestamp.body) === "unauthorized",
      "Stale timestamp response was not unauthorized.",
    );

    const replayBody = JSON.stringify(receipt.payload);
    const replayNowSec = Math.floor(Date.now() / 1000);
    const replayHeaders = signStandardWebhook({
      id: receipt.webhookId,
      timestampSec: replayNowSec,
      body: replayBody,
      secrets: [record.secret],
    });
    const replay = await postSignedWebhook(record.callbackUrl, replayBody, replayHeaders);
    invariant(
      replay.status === 200,
      `Duplicate Webhook-Id replay expected HTTP 200, got ${replay.status}.`,
    );
    invariant(
      isRecord(replay.body) && replay.body.ok === true && replay.body.duplicate === true,
      "Duplicate Webhook-Id replay did not return { ok: true, duplicate: true }.",
    );
    await dispatcher.drainPending();
    invariant(
      delivered.length === 1,
      "Duplicate replay produced a second WatchRulesBroker delivery.",
    );
    invariant(fakeBrain.invocations.length === 1, "Duplicate replay re-ran hydration.");
    invariant(
      ledger.connectorEvents.listReceiptsForSubscription(subscription.id).length === 1,
      "Duplicate replay persisted a second receipt.",
    );

    const unsubscribe = await requestJson(
      `${origin}/v1/plugins/events/subscriptions/${encodeURIComponent(subscription.id)}`,
      { method: "DELETE" },
    );
    invariant(
      unsubscribe.status === 200,
      `Unsubscribe expected HTTP 200, got ${unsubscribe.status}.`,
    );
    invariant(
      isRecord(unsubscribe.body) && unsubscribe.body.removed === true,
      "Unsubscribe did not return { removed: true }.",
    );
    invariant(
      ledger.connectorEvents.getSubscription(subscription.id) === undefined,
      "Unsubscribed row remained in the Overseer ledger.",
    );
    const afterUnsubscribe = await requestJson(`${origin}/v1/plugins/events`);
    const afterUnsubscribeSnapshot = connectorEventsSnapshotSchema.parse(afterUnsubscribe.body);
    invariant(
      afterUnsubscribeSnapshot.subscriptions.length === 0,
      "Snapshot still lists a subscription after unsubscribe.",
    );

    await feedFixture({
      repo,
      runDir: fixture.runDir,
      tempDir,
      fileName: "feed-2.json",
      messageId: SYNTHETIC_ID_2,
      text: SYNTHETIC_TEXT_2,
      label: "Second",
      daemonPids: state.daemonPids,
    });

    // Negative assertion: wait past waconnectd's 5s chat_activity debounce + 1s delivery poll.
    await Bun.sleep(FEED_DEBOUNCE_WAIT_MS);
    invariant(delivered.length === 1, "Post-unsubscribe message produced a new watch delivery.");
    invariant(fakeBrain.invocations.length === 1, "Post-unsubscribe message re-ran hydration.");
    invariant(eventNotifications === 1, "Post-unsubscribe message reached Overseer dispatch.");

    const revokedNowSec = Math.floor(Date.now() / 1000);
    const revokedBody = chatActivityEnvelope("evt_after_revoke", fixture.chatId, revokedNowSec);
    const revokedHeaders = signStandardWebhook({
      id: "evt_after_revoke",
      timestampSec: revokedNowSec,
      body: revokedBody,
      secrets: [record.secret],
    });
    const revokedCallback = await postSignedWebhook(
      record.callbackUrl,
      revokedBody,
      revokedHeaders,
    );
    invariant(
      revokedCallback.status === 410,
      `Revoked callback expected HTTP 410 Gone, got ${revokedCallback.status}.`,
    );
    invariant(
      errorCodeFrom(revokedCallback.body) === "gone",
      "Revoked callback response was not gone.",
    );

    const receiptResult = await runCommand(
      [waconnectctlBinary, "-data", join(fixture.runDir, "data"), "receipt", "-limit", "1000"],
      { cwd: ROOT, timeoutMs: 30_000 },
    );
    invariant(
      receiptResult.exitCode === 0,
      `waconnectctl receipt exited ${receiptResult.exitCode}: ${scrub(receiptResult.stderr).slice(0, 500)}`,
    );
    const daemonReceipt = parseDaemonReceipt(receiptResult.stdout);
    const auditCounts = new Map<string, number>();
    for (const row of daemonReceipt.audit) {
      auditCounts.set(row.event, (auditCounts.get(row.event) ?? 0) + 1);
    }
    const subscribedCount = auditCounts.get("events.subscribed") ?? 0;
    const deliveredCount = auditCounts.get("events.delivered") ?? 0;
    const unsubscribedCount = auditCounts.get("events.unsubscribed") ?? 0;
    const deliveryFailedCount = auditCounts.get("events.delivery_failed") ?? 0;
    const readRows = daemonReceipt.audit.filter(
      (row) => row.tool === "read_messages" && row.result === "ok",
    );
    invariant(
      daemonReceipt.allowEventSubscriptions,
      "Daemon receipt shows event subscriptions off.",
    );
    invariant(subscribedCount >= 1, "Daemon receipt lacks events.subscribed.");
    invariant(
      deliveredCount === 1,
      `Daemon receipt expected one events.delivered, found ${deliveredCount}.`,
    );
    invariant(unsubscribedCount >= 1, "Daemon receipt lacks events.unsubscribed.");
    invariant(
      deliveryFailedCount === 0,
      `Daemon receipt contains ${deliveryFailedCount} events.delivery_failed row(s).`,
    );
    invariant(readRows.length >= 1, "Daemon receipt lacks an ok read_messages call.");
    invariant(
      readRows.some((row) => row.namedChat === true),
      "Daemon receipt read_messages row is not marked named_chat.",
    );
    invariant(
      daemonReceipt.agentActiveSubscriptions.length >= 1 &&
        daemonReceipt.agentActiveSubscriptions.every((count) => count === 0),
      "Daemon receipt did not confirm agent has zero active subscriptions after unsubscribe.",
    );

    summary = {
      ok: true,
      fixture: {
        host: "t3",
        replay: true,
        loopbackEvents: true,
        daemonVersion: fixture.daemonVersion,
      },
      discovery: { events: discoveredEvents },
      subscription: {
        state: subscription.state,
        verificationChallengeEchoed: true,
        snapshotSecretFree: true,
      },
      delivery: {
        dispatchState: receipt.dispatchState,
        hydratedTool: "read_messages",
        watchDeliveries: delivered.length,
        deliveryAction: deliveredEvent.delivery,
      },
      webhookSecurity: {
        badHmacStatus: badSignature.status,
        staleTimestampStatus: staleTimestamp.status,
        duplicateReplayStatus: replay.status,
        duplicateReplayJson: { ok: true, duplicate: true },
        extraDeliveries: delivered.length - 1,
      },
      revocation: {
        unsubscribeStatus: unsubscribe.status,
        postUnsubscribeDeliveries: delivered.length - 1,
        revokedCallbackStatus: revokedCallback.status,
      },
      daemonReceipt: {
        eventsSubscribed: subscribedCount,
        eventsDelivered: deliveredCount,
        eventsUnsubscribed: unsubscribedCount,
        eventsDeliveryFailed: deliveryFailedCount,
        readMessages: readRows.length,
      },
    };
  } catch (error) {
    failure = error;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    cleanup = await cleanupOnce();
  }

  invariant(cleanup, "Verification cleanup did not run.");
  if (failure) {
    const message = scrub(failure instanceof Error ? failure.message : String(failure));
    console.error(`waconnectd connector-events E2E failed: ${message}`);
    if (cleanup.issues.length > 0) {
      console.error(`cleanup issues: ${scrub(cleanup.issues.join("; "))}`);
    }
    process.exitCode = 1;
    return;
  }
  if (cleanup.issues.length > 0) {
    console.error(
      `waconnectd connector-events E2E cleanup failed: ${scrub(cleanup.issues.join("; "))}`,
    );
    process.exitCode = 1;
    return;
  }
  invariant(summary, "Verification completed without a summary.");
  console.log(
    JSON.stringify(
      {
        ...summary,
        cleanup: {
          supervisorExited: cleanup.supervisorExited,
          daemonExited: cleanup.daemonExited,
          fixtureRunDirRemoved: cleanup.fixtureRunDirRemoved,
          tempDirRemoved: cleanup.tempDirRemoved,
          strayProcesses: cleanup.strayProcesses,
        },
      },
      null,
      2,
    ),
  );
}

await main().catch((error) => {
  console.error(
    `waconnectd connector-events E2E crashed: ${scrub(error instanceof Error ? error.message : String(error))}`,
  );
  process.exitCode = 1;
});
