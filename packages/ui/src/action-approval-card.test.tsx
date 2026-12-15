import type { ActionApproval, CodingApproval } from "@overseer/protocol";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ActionApprovalCard,
  ApprovalDecisionController,
  type ApprovalDecision,
} from "./action-approval-card.tsx";

const NOW = 1_900_000_000_000;
const APPROVAL_ID = "daemon:coding:00000000-0000-4000-8000-000000000001";
const JOB_ID = "00000000-0000-4000-8000-000000000002";
const RULE_ID = "00000000-0000-4000-8000-000000000003";

const watchPending: Extract<ActionApproval, { state: "pending"; tool: "remove_watch_rule" }> = {
  state: "pending",
  approvalId: "daemon:watch:00000000-0000-4000-8000-000000000004",
  taskId: "task-watch",
  tool: "remove_watch_rule",
  args: { ruleId: RULE_ID },
  ruleName: "Synthetic alert",
  reason: "Stop this rule from matching future events.",
  expiresAt: NOW + 60_000,
};

const baseCoding = {
  state: "pending" as const,
  taskId: "task-coding",
  approvalId: APPROVAL_ID,
  expiresAt: NOW + 60_000,
  reason: "Untrusted web output preceded this coding request.",
  target: {
    projectId: "overseer",
    instanceId: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
  },
};

const delegateApproval: CodingApproval = {
  ...baseCoding,
  tool: "delegate_coding",
  args: { task: "  Run  unit tests\n  and report failures  " },
};

const steerApproval: CodingApproval = {
  ...baseCoding,
  target: {
    projectId: "overseer",
    instanceId: "codex",
    model: "gpt-6.3-astra",
  },
  tool: "coding_steer",
  args: { jobId: JOB_ID, message: "Focus on packages/protocol  first." },
};

const cancelApproval: CodingApproval = {
  ...baseCoding,
  tool: "coding_cancel",
  args: { jobId: JOB_ID },
};

const render = (
  approval: ActionApproval,
  options: {
    controller?: ApprovalDecisionController;
    now?: number;
    defaultExpanded?: boolean;
  } = {},
) =>
  renderToStaticMarkup(
    <ActionApprovalCard
      approval={approval}
      respond={async () => {}}
      controller={options.controller}
      now={options.now ?? NOW}
      defaultExpanded={options.defaultExpanded}
    />,
  );

test("preserves existing watch approval pending and resolved rendering", () => {
  const pendingHtml = render(watchPending);
  expect(pendingHtml).toContain("Remove watch rule");
  expect(pendingHtml).toContain("Synthetic alert");
  expect(pendingHtml).toContain(`<code>${RULE_ID}</code>`);
  expect(pendingHtml).toContain("<code>remove_watch_rule</code>");
  expect(pendingHtml).toContain("Stop this rule from matching future events.");
  expect(pendingHtml).toContain(">Deny</button>");
  expect(pendingHtml).toContain(">Allow once</button>");
  expect(pendingHtml).not.toContain("configured connectors");

  for (const [outcome, copy] of [
    ["removed", "Watch rule removed."],
    ["absent", "Watch rule was already absent."],
    ["denied", "Removal declined."],
    ["failed", "Watch rule could not be removed."],
    ["indeterminate", "Removal outcome unknown. Check the watch rules before trying again."],
  ] as const) {
    const resolvedHtml = render({
      state: "resolved",
      approvalId: watchPending.approvalId,
      tool: "remove_watch_rule",
      args: { ruleId: RULE_ID },
      outcome,
    });
    expect(resolvedHtml).toContain(copy);
    expect(resolvedHtml).not.toContain("<button");
  }
});

test("renders delegate_coding with exact instruction, target, effort, reason, scope, and buttons", () => {
  const html = render(delegateApproval);
  expect(html).toContain('aria-label="Start coding job"');
  expect(html).toContain("<h2>Start coding job</h2>");
  expect(html).toContain("<code>delegate_coding</code>");
  expect(html).toContain("<code>overseer</code>");
  expect(html).toContain("<code>gpt-6.3-astra</code>");
  expect(html).toContain("(codex)");
  expect(html).toContain("<dt>Effort</dt><dd><code>high</code></dd>");
  expect(html).toContain("Untrusted web output preceded this coding request.");
  expect(html).toContain(
    'aria-label="Instruction" tabindex="0">  Run  unit tests\n  and report failures  </pre>',
  );
  expect(html).toContain("full access");
  expect(html).toContain("shell");
  expect(html).toContain("configured connectors");
  expect(html).not.toContain(">Expand</button>");
  expect(html).toContain(">Deny</button>");
  expect(html).toContain(">Allow once</button>");

  const escapedHtml = render({
    ...delegateApproval,
    args: { task: 'Check <tag> & "quotes" verbatim' },
  });
  expect(escapedHtml).toContain("Check &lt;tag&gt; &amp; &quot;quotes&quot; verbatim");
  expect(escapedHtml).not.toContain("<tag>");
});

test("renders coding_steer with verbatim job ID and message, omitting absent reasoning effort", () => {
  const html = render(steerApproval);
  expect(html).toContain('aria-label="Send coding follow-up"');
  expect(html).toContain("<h2>Send coding follow-up</h2>");
  expect(html).toContain("<code>coding_steer</code>");
  expect(html).toContain(`<dt>Job ID</dt><dd><code>${JOB_ID}</code></dd>`);
  expect(html).not.toContain("<dt>Effort</dt>");
  expect(html).toContain("Focus on packages/protocol  first.");
  expect(html).toContain("full-access");
  expect(html).toContain("shell");
  expect(html).toContain("configured connectors");
  expect(html).toContain(">Deny</button>");
  expect(html).toContain(">Allow once</button>");
});

test("renders coding_cancel with verbatim job ID, target, scope, and no payload block", () => {
  const html = render(cancelApproval);
  expect(html).toContain('aria-label="Cancel coding job"');
  expect(html).toContain("<h2>Cancel coding job</h2>");
  expect(html).toContain("<code>coding_cancel</code>");
  expect(html).toContain(`<dt>Job ID</dt><dd><code>${JOB_ID}</code></dd>`);
  expect(html).toContain("<dt>Effort</dt><dd><code>high</code></dd>");
  expect(html).not.toContain("action-approval-card__payload");
  expect(html).toContain("full-access");
  expect(html).toContain("shell");
  expect(html).toContain("configured connectors");
  expect(html).toContain(">Deny</button>");
  expect(html).toContain(">Allow once</button>");
});

test("displays an 8000-char instruction verbatim and supports viewing expanded long content", () => {
  const longTask = `${"line 1  keep spacing\n".repeat(390)}tail`.slice(0, 8_000);
  expect(longTask.length).toBe(8_000);
  const longApproval: CodingApproval = {
    ...baseCoding,
    tool: "delegate_coding",
    args: { task: longTask },
  };

  const collapsedHtml = render(longApproval);
  expect(collapsedHtml).toContain(longTask);
  expect(collapsedHtml).toContain('aria-expanded="false"');
  expect(collapsedHtml).toContain(">Expand</button>");
  expect(collapsedHtml).not.toContain("action-approval-card__payload--expanded");

  const expandedHtml = render(longApproval, { defaultExpanded: true });
  expect(expandedHtml).toContain(longTask);
  expect(expandedHtml).toContain('aria-expanded="true"');
  expect(expandedHtml).toContain(">Collapse</button>");
  expect(expandedHtml).toContain("action-approval-card__payload--expanded");
});

test("enforces one-shot submission, disabled buttons while busy, failure recovery, and expiry", async () => {
  const calls: Array<{ approvalId: string; decision: ApprovalDecision }> = [];
  let settle!: () => void;
  let now = NOW;

  const controller = new ApprovalDecisionController(
    delegateApproval,
    (pending, decision) => {
      calls.push({ approvalId: pending.approvalId, decision });
      return new Promise<void>((resolve) => {
        settle = resolve;
      });
    },
    () => now,
  );

  // Initial state: active, not busy, not expired.
  expect(controller.state).toEqual({ busy: false, expired: false, error: "" });

  // First click locks buttons immediately; concurrent second click is ignored.
  const first = controller.decide("approve");
  expect(controller.state).toEqual({ busy: true, expired: false, error: "" });
  const busyHtml = render(delegateApproval, { controller, now });
  expect(busyHtml.match(/disabled=""/g)).toHaveLength(2);

  await controller.decide("deny");
  await controller.decide("approve");
  expect(calls).toEqual([{ approvalId: APPROVAL_ID, decision: "approve" }]);

  // Even if expiry passes while submitted, card stays busy rather than claiming expired.
  now = delegateApproval.expiresAt + 1;
  controller.markExpired();
  expect(render(delegateApproval, { controller, now })).not.toContain("Approval expired.");

  // Once resolved, one-shot stays locked so a second click cannot replay before server clears.
  settle();
  await first;
  expect(controller.state.busy).toBe(true);
  await controller.decide("deny");
  expect(calls).toEqual([{ approvalId: APPROVAL_ID, decision: "approve" }]);
});

test("re-enables after a failed submit if unexpired, and blocks submission when expired", async () => {
  let now = NOW;
  let attempts = 0;
  const controller = new ApprovalDecisionController(
    delegateApproval,
    async () => {
      attempts += 1;
      throw new Error("Control disconnected");
    },
    () => now,
  );

  await controller.decide("deny");
  expect(attempts).toBe(1);
  expect(controller.state).toEqual({
    busy: false,
    expired: false,
    error: "Control disconnected",
  });
  const errorHtml = render(delegateApproval, { controller, now });
  expect(errorHtml).toContain('role="alert"');
  expect(errorHtml).toContain("Control disconnected");
  expect(errorHtml).toContain(">Allow once</button>");

  // Once expired, card renders Approval expired and refuses further submissions.
  now = delegateApproval.expiresAt;
  await controller.decide("approve");
  expect(attempts).toBe(1);
  expect(controller.state.expired).toBe(true);
  const expiredHtml = render(delegateApproval, { controller, now });
  expect(expiredHtml).toContain("Approval expired.");
  expect(expiredHtml).not.toContain(">Allow once</button>");
  expect(expiredHtml).not.toContain(">Deny</button>");

  // Already-expired approval at initial render shows Approval expired immediately.
  const initialExpiredHtml = render({ ...delegateApproval, expiresAt: NOW }, { now: NOW });
  expect(initialExpiredHtml).toContain("Approval expired.");
  expect(initialExpiredHtml).not.toContain(">Allow once</button>");
});
