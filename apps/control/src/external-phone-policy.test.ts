import { expect, test } from "bun:test";
import { z } from "zod";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
  ExternalPhoneToolPolicy,
  OUTBOUND_OWNER_ESCALATION_TOOL_NAME,
  OWNER_LOCKED_ALLOWED_TOOL_NAMES,
  combineOperatorToolBindings,
  externalPhoneToolPolicy,
  isSandboxedPhoneContext,
  type ExternalPhonePolicyContext,
} from "./external-phone-policy.ts";
import { PhoneTrustGate } from "./phone-trust-gate.ts";
import { DaemonToolPolicy } from "./daemon-tool-policy.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { BrainSubagentCoordinator, brainSubagentToolNames } from "./brain-subagents.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const call = { toolCallId: "call-1" };

const PRIVATE_TOOL_NAMES = [
  // 1Password
  "onepassword_list_items",
  "onepassword_get_secret",
  "op_read",
  // T3 coding workers
  "start_coding_job",
  "send_coding_instruction",
  "stop_coding_job",
  "list_coding_jobs",
  // Computer Use
  "sky_cua_observe",
  "desktop_click",
  "desktop_type",
  "desktop_list_folder",
  "finder_files",
  "mac_window_observation",
  // Raw GPS / location / camera
  "look_ray",
  "phone_places",
  "get_call_weather",
  "camera_snapshot",
  // Shell / node-repl / raw filesystem / Obsidian
  "node_repl",
  "node_repl_reset",
  "obsidian_read_note",
  "obsidian_find_notes",
  "exec_shell",
  "read_file",
  // Arbitrary outbound messaging
  "draft_message",
  "send_whatsapp",
  "send_email",
  "send_sms",
  "fastmail_read",
  "gmail_read",
  // Subagents / plugins / daemon policy / memory
  "spawn_agent",
  "send_input",
  "wait_agent",
  "list_agents",
  "read_agent",
  "close_agent",
  "list_plugins",
  "tool_search",
  "memory_recall",
  "memory_retain",
  "list_watch_rules",
  "remove_watch_rule",
  "list_reminders",
  "save_reminder",
] as const;

const ALL_ALLOWLISTED_AND_ESCALATION = [
  ...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
  OUTBOUND_OWNER_ESCALATION_TOOL_NAME,
] as const;

function makeBinding(toolNames: readonly string[]) {
  const invoked: string[] = [];
  const binding: OperatorToolBinding = {
    tools: toolNames.map((name) => ({
      name,
      description: `Test tool ${name}`,
      inputSchema: z.strictObject({}),
    })),
    async invoke(name) {
      invoked.push(name);
      return { kind: "result", tool: name };
    },
  };
  return { binding, invoked };
}

function sortedNames(binding: OperatorToolBinding): string[] {
  return binding.tools.map((tool) => tool.name).toSorted();
}

test("owner_locked permits only end_phone_call at both registration and invocation time", async () => {
  const { binding, invoked } = makeBinding([
    ...ALL_ALLOWLISTED_AND_ESCALATION,
    ...PRIVATE_TOOL_NAMES,
  ]);
  const wrapped = externalPhoneToolPolicy.wrapBinding(binding, () => ({
    trustTier: "external_phone",
    authState: "owner_locked",
  }));

  expect(wrapped.tools.map((tool) => tool.name)).toEqual([...OWNER_LOCKED_ALLOWED_TOOL_NAMES]);

  const blockedInOwnerLocked = [
    "send_dtmf",
    "read_personal_reference",
    "phone_calendar_list",
    "pa_calendar_create_event",
    "append_now_followup",
    "lookup_personal_context",
    "verify_expected_delivery",
    "public_web_search",
    "public_web_fetch",
    "escalate_to_owner",
    ...PRIVATE_TOOL_NAMES,
  ];
  for (const name of blockedInOwnerLocked) {
    expect(wrapped.tools.some((tool) => tool.name === name)).toBe(false);
    expect(await wrapped.invoke(name, {}, call)).toMatchObject({ kind: "denied" });
  }
  expect(invoked).toEqual([]);

  expect(await wrapped.invoke("end_phone_call", {}, call)).toEqual({
    kind: "result",
    tool: "end_phone_call",
  });
  expect(invoked).toEqual(["end_phone_call"]);
});

test("owner_locked still denies send_dtmf and escalation even if allowOwnerEscalation is set", () => {
  const policy = new ExternalPhoneToolPolicy();
  const context: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
    authState: "owner_locked",
    allowOwnerEscalation: true,
  };
  expect(policy.isToolAllowed("end_phone_call", context)).toEqual({ allowed: true });
  expect(policy.isToolAllowed("send_dtmf", context)).toMatchObject({ allowed: false });
  expect(policy.isToolAllowed("escalate_to_owner", context)).toMatchObject({ allowed: false });
  expect([...policy.allowedToolSet(context)]).toEqual([...OWNER_LOCKED_ALLOWED_TOOL_NAMES]);
});

test("external_public permits only the base allowlist by default and gates escalate_to_owner", async () => {
  const { binding, invoked } = makeBinding([
    ...ALL_ALLOWLISTED_AND_ESCALATION,
    ...PRIVATE_TOOL_NAMES,
  ]);
  const defaultContext: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
    authState: "external_public",
  };
  const wrappedDefault = externalPhoneToolPolicy.wrapBinding(binding, () => defaultContext);

  expect(sortedNames(wrappedDefault)).toEqual(
    [...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES].toSorted(),
  );
  for (const name of EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES) {
    expect(await wrappedDefault.invoke(name, {}, call)).toEqual({ kind: "result", tool: name });
  }
  expect(invoked).toEqual([...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES]);

  expect(wrappedDefault.tools.some((tool) => tool.name === "escalate_to_owner")).toBe(false);
  expect(await wrappedDefault.invoke("escalate_to_owner", {}, call)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("outbound errand escalation"),
  });
  expect(invoked).not.toContain("escalate_to_owner");

  const wrappedEscalation = externalPhoneToolPolicy.wrapBinding(binding, () => ({
    ...defaultContext,
    allowOwnerEscalation: true,
  }));
  expect(sortedNames(wrappedEscalation)).toEqual(
    [...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES, "escalate_to_owner"].toSorted(),
  );
  expect(await wrappedEscalation.invoke("escalate_to_owner", {}, call)).toEqual({
    kind: "result",
    tool: "escalate_to_owner",
  });
  expect(invoked).toContain("escalate_to_owner");
});

test("every blocked category is stripped at registration and denied at execution in both sandboxed states", async () => {
  const { binding, invoked } = makeBinding([
    ...ALL_ALLOWLISTED_AND_ESCALATION,
    ...PRIVATE_TOOL_NAMES,
  ]);
  const contexts: ExternalPhonePolicyContext[] = [
    { trustTier: "external_phone", authState: "external_public" },
    { trustTier: "external_phone", authState: "owner_locked" },
  ];

  for (const context of contexts) {
    const wrapped = externalPhoneToolPolicy.wrapBinding(binding, () => context);
    const registered = new Set(wrapped.tools.map((tool) => tool.name));
    for (const blocked of PRIVATE_TOOL_NAMES) {
      expect(registered.has(blocked)).toBe(false);
      expect(await wrapped.invoke(blocked, {}, call)).toMatchObject({ kind: "denied" });
    }
  }
  expect(invoked).toEqual([]);
});

test("contradictory trust/auth combinations fail closed", async () => {
  const policy = new ExternalPhoneToolPolicy();
  const { binding } = makeBinding([...ALL_ALLOWLISTED_AND_ESCALATION, ...PRIVATE_TOOL_NAMES]);

  const ownerTrustLocked: ExternalPhonePolicyContext = {
    trustTier: "owner",
    authState: "owner_locked",
  };
  expect(isSandboxedPhoneContext(ownerTrustLocked)).toBe(true);
  expect([...policy.allowedToolSet(ownerTrustLocked)]).toEqual([
    ...OWNER_LOCKED_ALLOWED_TOOL_NAMES,
  ]);
  const wrappedLocked = policy.wrapBinding(binding, () => ownerTrustLocked);
  expect(wrappedLocked.tools.map((tool) => tool.name)).toEqual(["end_phone_call"]);
  expect(await wrappedLocked.invoke("send_dtmf", {}, call)).toMatchObject({ kind: "denied" });

  const ownerTrustExternalPublic: ExternalPhonePolicyContext = {
    trustTier: "owner",
    authState: "external_public",
  };
  expect(isSandboxedPhoneContext(ownerTrustExternalPublic)).toBe(true);
  expect(sortedNames(policy.wrapBinding(binding, () => ownerTrustExternalPublic))).toEqual(
    [...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES].toSorted(),
  );
  const wrappedPublic = policy.wrapBinding(binding, () => ownerTrustExternalPublic);
  expect(await wrappedPublic.invoke("onepassword_get_secret", {}, call)).toMatchObject({
    kind: "denied",
  });
  expect(await wrappedPublic.invoke("end_phone_call", {}, call)).toMatchObject({
    kind: "result",
  });

  const externalPhoneWithoutAuthState: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
  };
  expect(isSandboxedPhoneContext(externalPhoneWithoutAuthState)).toBe(true);
  expect([...policy.allowedToolSet(externalPhoneWithoutAuthState)]).toEqual([
    ...OWNER_LOCKED_ALLOWED_TOOL_NAMES,
  ]);
  const wrappedFailClosed = policy.wrapBinding(binding, () => externalPhoneWithoutAuthState);
  expect(wrappedFailClosed.tools.map((tool) => tool.name)).toEqual(["end_phone_call"]);
  expect(await wrappedFailClosed.invoke("read_personal_reference", {}, call)).toMatchObject({
    kind: "denied",
  });

  // Even an owner trustTier claiming owner_unlocked is not full owner without the trust gate's
  // consistent authState; and a non-owner trustTier with owner_unlocked still fails closed.
  const mismatched: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
    authState: "owner_unlocked",
  };
  expect(isSandboxedPhoneContext(mismatched)).toBe(true);
  expect([...policy.allowedToolSet(mismatched)]).toEqual([...OWNER_LOCKED_ALLOWED_TOOL_NAMES]);

  const realOwner: ExternalPhonePolicyContext = { trustTier: "owner" };
  expect(isSandboxedPhoneContext(realOwner)).toBe(false);
  expect(policy.allowedToolSet(realOwner)).toBe("all");
  expect(policy.isToolAllowed("onepassword_get_secret", realOwner)).toEqual({ allowed: true });
  const wrappedOwner = policy.wrapBinding(binding, () => realOwner);
  expect(wrappedOwner.tools.map((tool) => tool.name).toSorted()).toEqual(
    [...ALL_ALLOWLISTED_AND_ESCALATION, ...PRIVATE_TOOL_NAMES].toSorted(),
  );
});

test("isToolAllowed rejects malformed and whitespace-padded tool names", () => {
  const policy = new ExternalPhoneToolPolicy();
  const context: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
    authState: "external_public",
  };
  for (const bad of ["", " end_phone_call", "end_phone_call ", "end_phone_call\n", 123 as never]) {
    expect(policy.isToolAllowed(bad, context)).toEqual({
      allowed: false,
      reason: "Invalid tool name",
    });
  }
});

test("wrapBinding dynamically reflects a real PhoneTrustGate upgrade after passphrase unlock", async () => {
  const verifier = {
    async hasPassphrase() {
      return true;
    },
    async verifySpokenUtterance(text: string) {
      return text.trim().toLowerCase() === "open sesame";
    },
    async scrubPassphrase(text: string) {
      return text.replace(/open sesame/giu, "[scrubbed]");
    },
  };
  const gate = await PhoneTrustGate.create({
    callId: "call-dynamic-1",
    callerId: "+34669910242",
    ownerPhoneNumbers: ["+34669910242"],
    verifier,
    now: () => 1_000,
  });
  expect(gate.authState).toBe("owner_locked");
  expect(gate.trustTier).toBe("external_phone");

  const { binding, invoked } = makeBinding([
    "end_phone_call",
    "send_dtmf",
    "read_personal_reference",
    "onepassword_get_secret",
    "public_web_search",
  ]);
  const wrapped = externalPhoneToolPolicy.wrapBinding(binding, () => gate.policyContext());

  expect(wrapped.tools.map((tool) => tool.name)).toEqual(["end_phone_call"]);
  expect(await wrapped.invoke("send_dtmf", {}, call)).toMatchObject({ kind: "denied" });
  expect(await wrapped.invoke("end_phone_call", {}, call)).toEqual({
    kind: "result",
    tool: "end_phone_call",
  });

  const failed = await gate.handleCallerUtterance("not the passphrase");
  expect(failed.outcome).toBe("failed");
  expect(wrapped.tools.map((tool) => tool.name)).toEqual(["end_phone_call"]);
  expect(await wrapped.invoke("read_personal_reference", {}, call)).toMatchObject({
    kind: "denied",
  });

  const unlocked = await gate.handleCallerUtterance("open sesame");
  expect(unlocked.outcome).toBe("unlocked");
  expect(gate.authState).toBe("owner_unlocked");
  expect(gate.trustTier).toBe("owner");

  expect(wrapped.tools.map((tool) => tool.name).toSorted()).toEqual(
    [
      "end_phone_call",
      "send_dtmf",
      "read_personal_reference",
      "onepassword_get_secret",
      "public_web_search",
    ].toSorted(),
  );
  expect(await wrapped.invoke("onepassword_get_secret", {}, call)).toEqual({
    kind: "result",
    tool: "onepassword_get_secret",
  });
  expect(invoked).toEqual(["end_phone_call", "onepassword_get_secret"]);
});

test("wrapBinding strips desktop, verifyObservation, and getSkillOverride when sandboxed", async () => {
  const { binding } = makeBinding(["end_phone_call", "send_dtmf"]);
  const desktop = {
    isCurrent: () => true,
    beforeSend: async () => true,
  };
  const equipped: OperatorToolBinding = {
    ...binding,
    desktop,
    verifyObservation: async () => true,
    getSkillOverride: () => ({ model: "gpt-test", effort: "low" }),
  };

  for (const context of [
    { trustTier: "external_phone", authState: "external_public" },
    { trustTier: "external_phone", authState: "owner_locked" },
    { trustTier: "owner", authState: "owner_locked" },
    { trustTier: "external_phone" },
  ] as ExternalPhonePolicyContext[]) {
    const wrapped = externalPhoneToolPolicy.wrapBinding(equipped, () => context);
    expect(wrapped.desktop).toBeUndefined();
    expect(wrapped.verifyObservation).toBeUndefined();
    expect(wrapped.getSkillOverride).toBeUndefined();
  }

  let ctx: ExternalPhonePolicyContext = { trustTier: "owner" };
  const owner = externalPhoneToolPolicy.wrapBinding(equipped, () => ctx);
  expect(owner.desktop).toBeDefined();
  expect(owner.desktop?.isCurrent()).toBe(true);
  expect(await owner.desktop?.beforeSend()).toBe(true);
  expect(owner.verifyObservation).toBeDefined();
  expect(owner.getSkillOverride?.()).toEqual({ model: "gpt-test", effort: "low" });
  expect(await owner.verifyObservation?.()).toBe(true);

  // Dynamically downgrading immediately revokes desktop, verifyObservation, and getSkillOverride.
  ctx = { trustTier: "external_phone", authState: "owner_locked" };
  expect(owner.desktop?.isCurrent()).toBe(false);
  expect(await owner.desktop?.beforeSend()).toBe(false);
  expect(await owner.verifyObservation?.()).toBe(false);
  expect(owner.getSkillOverride?.()).toBeUndefined();
});

test("combineOperatorToolBindings rejects duplicate tool names and routes unique tools", async () => {
  const first = makeBinding(["end_phone_call", "send_dtmf"]).binding;
  const second = makeBinding(["public_web_search"]).binding;
  const combined = combineOperatorToolBindings([first, undefined, second]);
  expect(combined.tools.map((tool) => tool.name)).toEqual([
    "end_phone_call",
    "send_dtmf",
    "public_web_search",
  ]);
  expect(await combined.invoke("send_dtmf", {}, call)).toEqual({
    kind: "result",
    tool: "send_dtmf",
  });
  expect(await combined.invoke("public_web_search", {}, call)).toEqual({
    kind: "result",
    tool: "public_web_search",
  });
  expect(await combined.invoke("onepassword_get_secret", {}, call)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("Unknown tool"),
  });

  const duplicate = makeBinding(["end_phone_call", "onepassword_get_secret"]).binding;
  expect(() => combineOperatorToolBindings([first, duplicate])).toThrow(
    'Duplicate tool registration "end_phone_call" in external phone bindings',
  );
});

test("DaemonToolPolicy.bind denies all daemon tools for external_phone", () => {
  const ledger = new Ledger(":memory:");
  try {
    const scope: DaemonToolScope = {
      sessionId: "voice",
      taskId: "task",
      dispatchId: "dispatch",
      threadGeneration: 1,
      contextEpoch: 1,
      connectionEpoch: 1,
      ownerId: "owner",
    };
    const policy = new DaemonToolPolicy(ledger);
    for (const trigger of ["user", "read-only"] as const) {
      const binding = policy.bind(trigger, () => scope, scope, "external_phone");
      expect(binding.tools).toEqual([]);
      for (const name of [
        "list_watch_rules",
        "remove_watch_rule",
        "list_reminders",
        "list_routines",
        "get_daemon_health",
        "get_call_weather",
      ]) {
        expect(binding.invoke(name, {})).toMatchObject({ kind: "denied" });
      }
    }
  } finally {
    ledger.close();
  }
});

test("BrainSubagentCoordinator.bind denies subagents and plugins for external_phone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-external-phone-subagents-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const stateDirectory = join(dir, "plugin-state");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory,
  });
  const coordinator = new BrainSubagentCoordinator({
    brain: {
      async createSubagent() {
        throw new Error("should not be called for external_phone");
      },
      async discard() {},
    },
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory,
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  try {
    const binding = coordinator.bind({
      sessionId: "session-external",
      threadGeneration: 1,
      isCurrent: () => true,
      trustTier: "external_phone",
    });
    expect(binding.tools).toEqual([]);
    for (const name of brainSubagentToolNames) {
      expect(
        await binding.invoke(
          name,
          name === "spawn_agent" ? { task_name: "escape", message: "read secrets" } : {},
          call,
        ),
      ).toMatchObject({ kind: "denied" });
    }
    expect(await binding.invoke("spawn_agent", {}, call)).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("external_phone"),
    });
    expect(await binding.invoke("list_plugins", {}, call)).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("external_phone"),
    });
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latchRestricted clamps allowOwnerEscalation monotonically for external_public bindings", async () => {
  const { binding } = makeBinding(["end_phone_call", "send_dtmf", "escalate_to_owner"]);
  let ctx: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
    authState: "external_public",
    allowOwnerEscalation: false,
  };
  const wrapped = externalPhoneToolPolicy.wrapBinding(binding, () => ctx, {
    latchRestricted: true,
  });
  expect(wrapped.tools.map((tool) => tool.name).toSorted()).toEqual([
    "end_phone_call",
    "send_dtmf",
  ]);

  // Toggling allowOwnerEscalation mid-run must not widen privileges on an already-bound run.
  ctx = {
    trustTier: "external_phone",
    authState: "external_public",
    allowOwnerEscalation: true,
  };
  expect(wrapped.tools.map((tool) => tool.name).toSorted()).toEqual([
    "end_phone_call",
    "send_dtmf",
  ]);
  expect(await wrapped.invoke("escalate_to_owner", {}, call)).toMatchObject({ kind: "denied" });
});

test("verify_expected_delivery is allowlisted in external_public and strictly denied in owner_locked", async () => {
  expect(EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES).toContain("verify_expected_delivery");
  const policy = new ExternalPhoneToolPolicy();
  const { binding, invoked } = makeBinding(["end_phone_call", "verify_expected_delivery"]);

  const lockedWrapped = policy.wrapBinding(binding, () => ({
    trustTier: "external_phone",
    authState: "owner_locked",
    allowOwnerEscalation: true,
  }));
  expect(lockedWrapped.tools.map((tool) => tool.name)).toEqual(["end_phone_call"]);
  expect(await lockedWrapped.invoke("verify_expected_delivery", {}, call)).toMatchObject({
    kind: "denied",
  });
  expect(invoked).toEqual([]);

  const publicWrapped = policy.wrapBinding(binding, () => ({
    trustTier: "external_phone",
    authState: "external_public",
  }));
  expect(publicWrapped.tools.map((tool) => tool.name).toSorted()).toEqual([
    "end_phone_call",
    "verify_expected_delivery",
  ]);
  expect(await publicWrapped.invoke("verify_expected_delivery", {}, call)).toEqual({
    kind: "result",
    tool: "verify_expected_delivery",
  });
  expect(invoked).toEqual(["verify_expected_delivery"]);
});

test("the daemon's own reads are open on a call with somebody else and never on a locked line", async () => {
  const names = ["notes_read", "write_note", "end_phone_call"];
  const binding: OperatorToolBinding = {
    tools: names.map((name) => ({ name, description: name, inputSchema: z.strictObject({}) })),
    invoke: async (name) => ({ kind: "untrusted", source: "daemon", data: name }),
  };
  let context: ExternalPhonePolicyContext = {
    trustTier: "external_phone",
    authState: "external_public",
  };
  const wrapped = externalPhoneToolPolicy.wrapBinding(binding, () => context, {
    latchRestricted: true,
    ownerReads: new Set(["notes_read"]),
  });
  expect(wrapped.tools.map(({ name }) => name)).toEqual(["notes_read", "end_phone_call"]);
  expect(await wrapped.invoke("notes_read", {}, call)).toMatchObject({ data: "notes_read" });
  expect(await wrapped.invoke("write_note", {}, call)).toMatchObject({ kind: "denied" });

  context = { trustTier: "external_phone", authState: "owner_locked" };
  expect(wrapped.tools.map(({ name }) => name)).toEqual(["end_phone_call"]);
  expect(await wrapped.invoke("notes_read", {}, call)).toMatchObject({ kind: "denied" });
});
