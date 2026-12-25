import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionCatalogItem, SessionCatalogStatus } from "@overseer/protocol";
import { elementTree, mountComponent } from "./component-fixture.ts";
import { HistoryPanel, type HistoryApi, type HistoryChange } from "./history-panel.tsx";

const part = (sessionId: string, extra: Partial<SessionCatalogItem> = {}): SessionCatalogItem => ({
  sessionId,
  provider: "openai",
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T10:30:00.000Z",
  lastSequence: 4,
  threadGeneration: 1,
  contextEpoch: 1,
  contextStartSequence: 0,
  hasOutstandingWork: false,
  library: { title: `About ${sessionId}`, state: "ready" },
  persona: { id: "sky", revision: 1, displayName: "Kate" },
  ...extra,
});
const stopped = (kind: "session" | "all", sessionId = "boats"): SessionCatalogItem["deletion"] => ({
  deletionOperationId: `deletion-${kind}`,
  scope: kind === "all" ? { kind } : { kind, sessionId },
  state: "failed",
  sessionCount: 1,
  targetCount: 1,
  counts: { pending: 0, "verified-absent": 0, failed: 1, indeterminate: 0 },
});
const statusOf = (parts: readonly SessionCatalogItem[]): SessionCatalogStatus => {
  const hasOutstandingWork = parts.some((item) => item.hasOutstandingWork);
  const hasNonFinalizedDeletions = parts.some((item) => item.deletion);
  const deleteAllBlockers: SessionCatalogStatus["deleteAllBlockers"] = [];
  if (!parts.length) deleteAllBlockers.push("empty_catalog");
  if (hasOutstandingWork) deleteAllBlockers.push("outstanding_work");
  if (hasNonFinalizedDeletions) deleteAllBlockers.push("non_finalized_deletion");
  return {
    hasSessions: parts.length > 0,
    hasOutstandingWork,
    hasNonFinalizedDeletions,
    deleteAllEligible: !deleteAllBlockers.length,
    deleteAllBlockers,
  };
};

const realDocument = globalThis.document;
const realSetInterval = globalThis.setInterval;
beforeEach(() => {
  globalThis.document = Object.assign(new EventTarget(), { hidden: false }) as Document;
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
});
afterEach(() => {
  globalThis.document = realDocument;
  globalThis.setInterval = realSetInterval;
});

async function mount(initial: SessionCatalogItem[], overrides: Partial<HistoryApi> = {}) {
  let parts = initial;
  const changes: HistoryChange[] = [];
  const retried: string[] = [];
  const api: HistoryApi = {
    page: async ({ limit, cursor }) => {
      const from = cursor ? parts.findIndex(({ sessionId }) => sessionId === cursor) : 0;
      const next = parts[from + limit]?.sessionId;
      const sessions = parts.slice(from, from + limit);
      return { sessions, hasMore: next !== undefined, nextCursor: next ?? null };
    },
    status: async () => statusOf(parts),
    preview: async (scope) => ({
      confirmationToken: `token-${scope.kind}`,
      scope,
      expiresAt: 1,
      sessionCount: scope.kind === "all" ? parts.length : 1,
      targetCount: 2,
    }),
    retry: async (id) => {
      retried.push(id);
      return { ...stopped("session"), state: "finalized" };
    },
    change: async (change) => void changes.push(change),
    ...overrides,
  };
  const panel = mountComponent(
    HistoryPanel,
    { api, className: "sheet", onBack() {} },
    { effects: true },
  );
  const calm = async () => {
    for (let turn = 0; turn < 3; turn++) {
      await panel.settle();
      panel.render();
    }
  };
  await calm();
  const buttons = (label: string) =>
    [...elementTree(panel.element("history-panel"))].filter(
      ({ props }) => props.onClick && [props.children].flat().join("") === label,
    );
  return {
    panel,
    changes,
    retried,
    buttons,
    setParts: (next: SessionCatalogItem[]) => void (parts = next),
    async press(label: string, index = 0) {
      const button = buttons(label)[index]!;
      expect(button.props.disabled).toBeFalsy();
      panel.fire(button, "onClick");
      await calm();
    },
  };
}

test("deleting a part asks first, starts on Cancel and sends the confirmation once", async () => {
  const { panel, changes, buttons, press, setParts } = await mount([part("boats"), part("trains")]);
  expect(panel.markup()).toContain("About boats");
  await press("Delete", 0);
  expect(panel.markup()).toContain("Delete this part?");
  expect(panel.markup()).toContain("2 work threads");
  expect(buttons("Cancel")[0]!.props.autoFocus).toBe(true);
  expect(changes).toEqual([]);

  setParts([part("trains")]);
  await press("Delete for good");
  expect(changes).toEqual([
    {
      action: "delete",
      scope: { kind: "session", sessionId: "boats" },
      confirmationToken: "token-session",
    },
  ]);
  expect(panel.markup()).toContain("Deleted.");
  expect(panel.markup()).not.toContain("About boats");
});

test("everything can be deleted only when nothing goes on, and the owner reads why", async () => {
  const busy = await mount([part("boats"), part("trains", { hasOutstandingWork: true })]);
  expect(busy.buttons("Delete everything from this device")[0]!.props.disabled).toBe(true);
  expect(busy.panel.markup()).toContain("Some work still goes on");
  expect(busy.buttons("Delete").map(({ props }) => props.disabled)).toEqual([false, true]);
  expect(busy.buttons("Reset").map(({ props }) => props.disabled)).toEqual([false, true]);

  const free = await mount([part("boats"), part("trains")]);
  await free.press("Delete everything from this device");
  expect(free.panel.markup()).toContain("everything from this device, 2 parts");
  await free.press("Cancel");
  expect(free.changes).toEqual([]);
});

test("a computer that deletes everything of all devices does not say that the others keep it", async () => {
  const phone = await mount([part("boats")]);
  expect(phone.panel.markup()).toContain("delete those from this device.");
  await phone.press("Delete everything from this device");
  expect(phone.panel.markup()).toContain("What you said on your other devices stays.");

  const computer = await mount([part("boats")], { deletesAllDevices: true });
  // The list has the parts of all computers, and everything is more than that.
  expect(computer.panel.markup()).toContain("delete those from your computers.");
  expect(computer.panel.markup()).toContain("also takes what was said on your other devices.");
  await computer.press("Delete everything from all your devices");
  expect(computer.panel.markup()).toContain("everything from all your devices, 1 part?");
  expect(computer.panel.markup()).not.toContain("stays");
});

test("a deletion that stopped can be tried again, for a part and for everything", async () => {
  const one = await mount([part("boats", { deletion: stopped("session") })]);
  expect(one.panel.markup()).toContain("Not deleted yet");
  await one.press("Try to delete again");
  expect(one.retried).toEqual(["deletion-session"]);

  const all = await mount([part("boats", { deletion: stopped("all") }), part("trains")]);
  await all.press("Try to delete everything again");
  expect(all.retried).toEqual(["deletion-all"]);
});

test("a deletion that fails says so and does not claim that anything is gone", async () => {
  const { panel, press } = await mount([part("boats")], {
    change: async () => ({ deletion: { state: "failed" } }),
  });
  await press("Delete");
  await press("Delete for good");
  expect(panel.markup()).toContain("could not be deleted");
  expect(panel.markup()).not.toContain("Deleted.");
});

test("a reset sends the part as it was shown, and a call blocks every change", async () => {
  const boats = part("boats");
  const open = await mount([boats]);
  await open.press("Reset");
  await open.press("Reset");
  expect(open.changes).toEqual([{ action: "reset", item: boats }]);

  const calling = await mount([boats], { blocked: () => "End the call first." });
  await calling.press("Delete");
  expect(calling.panel.markup()).toContain("End the call first.");
  expect(calling.panel.markup()).not.toContain("Delete this part?");
});

test("older parts load on request, and nothing offers to continue one", async () => {
  const many = Array.from({ length: 60 }, (_, index) => part(`topic-${index}`));
  const { panel, buttons, press } = await mount(many);
  expect(buttons("Delete")).toHaveLength(50);
  await press("Show more");
  expect(buttons("Delete")).toHaveLength(60);
  expect(panel.markup()).not.toMatch(/session|resume|continue/iu);
});

test("a history that cannot be read says so and keeps what was shown", async () => {
  const { panel } = await mount([], {
    page: async () => Promise.reject(new Error("offline")),
  });
  expect(panel.markup()).toContain("out of reach right now");
  expect(panel.markup()).not.toContain("Nothing has been said yet");
});
