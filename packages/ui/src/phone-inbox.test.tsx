import type {
  PhoneDecisionCard,
  PhoneDecisionReplyResponse,
  PhoneInboxAction,
  PhoneInboxItem,
  PhoneInboxSnapshot,
} from "@overseer/protocol";
import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import {
  PhoneInbox,
  PhoneInboxItemCard,
  type PhoneInboxItemCardProps,
  type PhoneInboxProps,
} from "./phone-inbox.tsx";
import { mountComponent } from "./component-fixture.ts";

const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2020-01-01T00:00:00.000Z";

const fixtureCard: PhoneDecisionCard = {
  cardId: "card-fixture-1",
  errandId: "errand-fixture-1",
  sessionId: "session-fixture-1",
  revision: 1,
  title: "Approve repair quote?",
  question: "Taller Norte quoted 95 € (above the 80 € cap). Proceed?",
  lockScreenPrompt: "Phone errand needs your decision",
  urgency: "high",
  state: "pending",
  options: [
    { id: "opt-yes", label: "Approve 95 €", kind: "yes" },
    { id: "opt-no", label: "Decline", kind: "no" },
  ],
  allowFreeText: true,
  createdAt: "2026-12-19T10:00:00.000Z",
  expiresAt: FUTURE,
  singleUseNonce: "nonce-fixture-abc",
};

const fixtureActions: PhoneInboxAction[] = [
  { id: "act-correct", label: "Correct pickup time", kind: "correct" },
  { id: "act-callback", label: "Request callback", kind: "callback" },
  { id: "act-cancel", label: "Cancel errand", kind: "cancel" },
];

function makeItem(overrides: Partial<PhoneInboxItem> = {}): PhoneInboxItem {
  return {
    itemId: "inbox-fixture-1",
    kind: "callback_update",
    priority: "high",
    state: "unread",
    errandId: "errand-fixture-1",
    callSessionId: "call-fixture-1",
    sessionId: "session-fixture-1",
    title: "Taller Norte called back",
    summary: "Brake repair ready at 18:00 for 52,50 €.",
    lockScreenSummary: "Phone errand update ready",
    agreements: ["Ready at 18:00", "Total 52,50 €"],
    openItems: ["Bring the registration document"],
    scrubbedTranscript: [
      {
        id: "turn-1",
        role: "caller",
        text: "Hola, la reparación está lista.",
        createdAt: "2026-12-19T10:01:00.000Z",
        sequence: 1,
      },
      {
        id: "turn-2",
        role: "assistant",
        text: "Gracias, ¿a qué hora podemos recogerla?",
        createdAt: "2026-12-19T10:01:05.000Z",
        sequence: 2,
      },
      {
        id: "turn-3",
        role: "whisper",
        text: "Confirm pickup before 18:00.",
        createdAt: "2026-12-19T10:01:08.000Z",
        sequence: 3,
      },
      {
        id: "turn-4",
        role: "system",
        text: "Bridge <reset> & retry",
        createdAt: "2026-12-19T10:01:09.000Z",
        sequence: 4,
      },
    ],
    linkedCalendarEventId: "cal-fixture-1",
    linkedNowFollowupId: "followup-fixture-1",
    decisionCardId: "card-fixture-1",
    actions: fixtureActions,
    deepLink: "overseer://phone-inbox/inbox-fixture-1?untrusted=1",
    createdAt: "2026-12-19T10:01:00.000Z",
    updatedAt: "2026-12-19T10:01:10.000Z",
    expiresAt: FUTURE,
    dedupeKey: "callback:errand-fixture-1:session-fixture-2",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PhoneInboxSnapshot> = {}): PhoneInboxSnapshot {
  return {
    items: [makeItem()],
    pendingDecisions: [fixtureCard],
    unreadCount: 1,
    updatedAt: "2026-12-19T10:02:00.000Z",
    recordCalls: false,
    ...overrides,
  };
}

const acceptReply = async (): Promise<PhoneDecisionReplyResponse> => ({
  ok: true,
  status: "accepted",
});

const renderInbox = (
  snapshot: PhoneInboxSnapshot | null = makeSnapshot(),
  overrides: Partial<PhoneInboxProps> = {},
) => renderToStaticMarkup(<PhoneInbox snapshot={snapshot} onReply={acceptReply} {...overrides} />);

function createItemHarness(initialProps: PhoneInboxItemCardProps) {
  const card = mountComponent(PhoneInboxItemCard, initialProps);
  return {
    ...card,
    pressAction(actionId: string) {
      const button = card
        .elements("phone-inbox__action")
        .find((element) => element.props["data-action-id"] === actionId);
      if (!button) throw new Error(`No action button for ${actionId}`);
      card.fire(button, "onClick");
    },
    pressReview: () => card.fire("phone-inbox__review", "onClick"),
    pressDelete: () => card.fire("phone-inbox__delete", "onClick"),
    pressRetry: () => card.fire("phone-inbox__retry", "onClick"),
    pressLink: (className: string) => card.fire(className, "onClick"),
  };
}

const job = (status: "finished" | "failed" | "needs_decision") =>
  makeItem({ kind: "job_result", errandId: undefined, job: { status }, actions: [] });

describe("PhoneInbox rendering", () => {
  test.each([
    ["es-ES", "Decisiones pendientes", "Enviar respuesta", "Urgencia alta"],
    ["it-IT", "Decisioni in sospeso", "Invia risposta", "Urgenza alta"],
  ] as const)(
    "the decision and its inbox follow the same language (%s)",
    (language, heading, send, urgency) => {
      const html = renderInbox(makeSnapshot(), { language });
      for (const part of [heading, send, urgency, fixtureCard.question])
        expect(html).toContain(part);
      expect(html).not.toContain("Choose a reply");
    },
  );
  test("a card that was answered does not ask for it any more", () => {
    const summary = "Open the conversation to answer.";
    const card = { ...job("needs_decision"), dedupeKey: "job:tea:card:lamps", summary };
    const shown = (state: "unread" | "acted", item: PhoneInboxItem = card) =>
      renderToStaticMarkup(<PhoneInboxItemCard item={{ ...item, state }} />);
    expect(shown("unread")).toContain(summary);
    expect(shown("acted")).toContain("This does not wait for you any more.");
    expect(shown("acted")).not.toContain(summary);
    expect(shown("acted")).not.toContain("Job needs you");
    expect(shown("acted", { ...card, dedupeKey: "job:tea" })).toContain(summary);
  });

  test("renders nothing without a snapshot", () => {
    expect(renderInbox(null)).toBe("");
  });

  test("renders header, unread count, privacy note, decisions and item details", () => {
    const html = renderInbox(makeSnapshot(), {
      onAction: async () => {},
      onReview: async () => {},
      onDelete: async () => {},
      onOpenCalendarEvent: () => {},
      onOpenNowFollowup: () => {},
      onOpenDecisionCard: () => {},
    });
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="Phone inbox"');
    expect(html).toContain("Phone inbox");
    expect(html).toContain("1 unread");
    expect(html).not.toContain("No call audio recorded");
    expect(html).toContain("Pending decisions (1)");
    expect(html).toContain("Approve repair quote?");
    expect(html).toContain("Updates (1)");
    expect(html).toContain('data-item-id="inbox-fixture-1"');
    expect(html).toContain('data-kind="callback_update"');
    expect(html).toContain('data-priority="high"');
    expect(html).toContain('data-unread="true"');
    expect(html).toContain("Callback update");
    expect(html).toContain("High");
    expect(html).toContain("Unread");
    expect(html).toContain("Taller Norte called back");
    expect(html).toContain("Brake repair ready at 18:00 for 52,50 €.");
    expect(html).toContain("Agreements");
    expect(html).toContain("Ready at 18:00");
    expect(html).toContain("Total 52,50 €");
    expect(html).toContain("Open items");
    expect(html).toContain("Bring the registration document");
    expect(html).toContain("Scrubbed transcript (4)");
    expect(html).not.toContain("Call audio is not recorded.");
    expect(html).toContain("Caller");
    expect(html).toContain("Hola, la reparación está lista.");
    expect(html).toContain("Assistant");
    expect(html).toContain("Whisper");
    expect(html).toContain("Confirm pickup before 18:00.");
    expect(html).toContain("System");
    expect(html).toContain("Bridge &lt;reset&gt; &amp; retry");
    expect(html).not.toContain("<reset>");
    expect(html).toContain("Calendar event");
    expect(html).toContain("Follow-up");
    expect(html).toContain("Decision");
    expect(html).toContain("Correct pickup time");
    expect(html).toContain("Request callback");
    expect(html).toContain("Cancel errand");
    expect(html).toContain('data-kind="correct"');
    expect(html).toContain('data-kind="callback"');
    expect(html).toContain('data-kind="cancel"');
    expect(html).toContain("Review</span></button>");
    expect(html).toContain("Delete</span></button>");
  });

  test("never renders untrusted deep links or anchors", () => {
    const html = renderInbox(makeSnapshot(), {
      onOpenCalendarEvent: () => {},
      onOpenNowFollowup: () => {},
      onOpenDecisionCard: () => {},
    });
    expect(html).not.toContain("overseer://");
    expect(html).not.toContain("untrusted=1");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<a>");
    expect(html).not.toContain("href=");
  });

  test("omits linked buttons when no callbacks are supplied", () => {
    const html = renderInbox();
    expect(html).not.toContain("Calendar event");
    expect(html).not.toContain(">Follow-up<");
    expect(html).not.toContain(">Decision<");
  });

  test("omits optional detail sections when absent and renders empty state", () => {
    const html = renderInbox(
      makeSnapshot({
        items: [
          makeItem({
            agreements: undefined,
            openItems: [],
            scrubbedTranscript: [],
            linkedCalendarEventId: undefined,
            linkedNowFollowupId: undefined,
            decisionCardId: undefined,
            actions: [],
          }),
        ],
        pendingDecisions: [],
        unreadCount: 0,
      }),
    );
    expect(html).toContain("No unread");
    expect(html).not.toContain("Pending decisions");
    expect(html).not.toContain("Scrubbed transcript");
    expect(html).not.toContain("Agreements");
    expect(html).not.toContain("Open items");
    expect(html).not.toContain("phone-inbox__actions");

    const empty = renderInbox(makeSnapshot({ items: [], pendingDecisions: [], unreadCount: 0 }));
    expect(empty).toContain("You&#x27;re all caught up.");
    expect(empty).toContain("Updates (0)");

    const decisionsOnly = renderInbox(
      makeSnapshot({ items: [], pendingDecisions: [fixtureCard], unreadCount: 0 }),
    );
    expect(decisionsOnly).toContain("Pending decisions (1)");
    expect(decisionsOnly).toContain("No updates yet.");
  });

  test("marks the focused item and card", () => {
    const html = renderInbox(makeSnapshot(), {
      focusedItemId: "inbox-fixture-1",
      focusedCardId: "card-fixture-1",
    });
    expect(html).toContain('data-focused="true"');
    expect(html).toContain("phone-inbox__item--focused");
    expect(html).toContain("phone-decision-card--focused");
  });

  test("renders priority and state badges for every item variant", () => {
    const items = [
      makeItem({ itemId: "critical-unread", priority: "critical", state: "unread" }),
      makeItem({ itemId: "quiet-read", priority: "quiet", state: "read" }),
      makeItem({ itemId: "normal-acted", priority: "normal", state: "acted" }),
      makeItem({ itemId: "dismissed-item", priority: "normal", state: "dismissed" }),
      makeItem({ itemId: "expired-item", priority: "high", state: "expired" }),
    ];
    const html = renderInbox(makeSnapshot({ items, pendingDecisions: [], unreadCount: 1 }));
    expect(html).toContain("Critical");
    expect(html).toContain("Quiet");
    expect(html).toContain("Handled");
    expect(html).toContain("Dismissed");
    expect(html).toContain("Expired");
  });

  test("says of a job how urgent it is only if that is more than an alert", () => {
    for (const [item, label, isShown] of [
      [{ priority: "high" }, "High", true],
      [{ kind: "job_result", priority: "high" }, "High", false],
      [{ kind: "assistant_message", priority: "normal" }, "Normal", false],
      [{ kind: "job_result", priority: "critical" }, "Critical", true],
    ] as const)
      expect(
        renderToStaticMarkup(<PhoneInboxItemCard item={makeItem(item)} />).includes(label),
      ).toBe(isShown);
  });

  test("disables interactions on expired items and duplicate states", () => {
    const expired = renderInbox(
      makeSnapshot({
        items: [makeItem({ state: "expired", actions: fixtureActions })],
        pendingDecisions: [],
      }),
      { onAction: async () => {}, onReview: async () => {}, onDelete: async () => {} },
    );
    expect(expired).toContain("This item expired. Actions are disabled.");
    const actionButtons =
      expired.match(/<button[^>]*class="[^"]*phone-inbox__action[^"]*"[^>]*>/g) ?? [];
    expect(actionButtons.length).toBe(3);
    for (const button of actionButtons) expect(button).toContain('disabled=""');
    expect(expired).toMatch(/<button[^>]*class="[^"]*phone-inbox__delete[^"]*"[^>]*disabled=""/);

    const acted = renderInbox(
      makeSnapshot({
        items: [makeItem({ state: "acted", actions: fixtureActions })],
        pendingDecisions: [],
      }),
      { onAction: async () => {}, onReview: async () => {}, onDelete: async () => {} },
    );
    expect(acted).toContain("This item was already handled.");
    const actedActions =
      acted.match(/<button[^>]*class="[^"]*phone-inbox__action[^"]*"[^>]*>/g) ?? [];
    expect(actedActions.length).toBe(3);
    for (const button of actedActions) expect(button).toContain('disabled=""');
    expect(acted).not.toContain("Review</span></button>");
    expect(acted).toMatch(/<button[^>]*class="[^"]*phone-inbox__delete[^"]*"[^>]*>/);
    expect(acted).not.toMatch(/<button[^>]*class="[^"]*phone-inbox__delete[^"]*"[^>]*disabled=""/);

    const pastItem = renderInbox(
      makeSnapshot({
        items: [makeItem({ expiresAt: PAST })],
        pendingDecisions: [],
      }),
      { onAction: async () => {}, onReview: async () => {}, onDelete: async () => {} },
    );
    expect(pastItem).toContain("This item expired. Actions are disabled.");
  });

  test("disables interactions and explains stale snapshots", () => {
    const html = renderInbox(makeSnapshot(), {
      stale: true,
      onAction: async () => {},
      onReview: async () => {},
      onDelete: async () => {},
    });
    expect(html).toContain("This inbox is out of date. Refresh to see the latest updates.");
    expect(html).toContain("This inbox is out of date. Refresh to try again.");
    expect(html).toContain("This decision is out of date.");
    const actions = html.match(/<button[^>]*class="[^"]*phone-inbox__action[^"]*"[^>]*>/g) ?? [];
    expect(actions.length).toBe(3);
    for (const button of actions) expect(button).toContain('disabled=""');
  });
});

describe("PhoneInboxItemCard interactions", () => {
  test("sends scoped item actions and prevents duplicate in-flight taps", async () => {
    const calls: Array<{ item: PhoneInboxItem; action: PhoneInboxAction }> = [];
    let resolveAction: (() => void) | undefined;
    const onAction = mock((item: PhoneInboxItem, action: PhoneInboxAction) => {
      calls.push({ item, action });
      return new Promise<void>((resolve) => {
        resolveAction = resolve;
      });
    });
    const card = createItemHarness({
      item: makeItem(),
      onAction,
      onReview: async () => {},
      onDelete: async () => {},
    });
    card.pressAction("act-correct");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.item.itemId).toBe("inbox-fixture-1");
    expect(calls[0]!.action).toEqual({
      id: "act-correct",
      label: "Correct pickup time",
      kind: "correct",
    });
    expect(card.markup()).toContain("Sending…");
    expect(card.element("phone-inbox__review").props.disabled).toBe(true);
    expect(card.element("phone-inbox__delete").props.disabled).toBe(true);
    for (const button of card.elements("phone-inbox__action")) {
      expect(button.props.disabled).toBe(true);
    }

    card.pressAction("act-callback");
    expect(calls).toHaveLength(1);
    resolveAction?.();
    await card.settle();
    card.render();
    expect(card.markup()).toContain("Correction sent.");
    expect(card.markup()).not.toContain("Sending…");
    expect(card.element("phone-inbox__review").props.disabled).toBe(false);
  });

  test("renders and invokes correct, callback and cancel actions with specific feedback", async () => {
    const statuses: Record<string, string> = {
      "act-correct": "Correction sent.",
      "act-callback": "Callback requested.",
      "act-cancel": "Cancelled.",
    };
    for (const [actionId, expectedStatus] of Object.entries(statuses)) {
      const onAction = mock(async () => {});
      const card = createItemHarness({ item: makeItem(), onAction });
      card.pressAction(actionId);
      await card.settle();
      card.render();
      expect(onAction).toHaveBeenCalledTimes(1);
      expect(card.markup()).toContain(expectedStatus);
      expect(card.markup()).toContain('role="status"');
    }
  });

  test("reviews and deletes items through scoped callbacks", async () => {
    const onReview = mock(async () => {});
    const reviewCard = createItemHarness({ item: makeItem(), onReview });
    reviewCard.pressReview();
    expect(reviewCard.markup()).toContain("Saving…");
    await reviewCard.settle();
    reviewCard.render();
    expect(onReview).toHaveBeenCalledWith(makeItem(), undefined);
    expect(reviewCard.markup()).toContain("Marked reviewed.");

    const onDelete = mock(async () => {});
    const deleteCard = createItemHarness({ item: makeItem(), onDelete });
    deleteCard.pressDelete();
    expect(deleteCard.markup()).toContain("Deleting…");
    await deleteCard.settle();
    deleteCard.render();
    expect(onDelete).toHaveBeenCalledWith(makeItem(), undefined);
    expect(deleteCard.markup()).toContain("Deleted.");
  });

  test("routes linked calendar, follow-up and decision callbacks without URLs", async () => {
    const calendar = mock(() => {});
    const followup = mock(() => {});
    const decision = mock(() => {});
    const card = createItemHarness({
      item: makeItem(),
      onOpenCalendarEvent: calendar,
      onOpenNowFollowup: followup,
      onOpenDecisionCard: decision,
    });
    card.elements("phone-inbox__link")[0]!.props.onClick();
    card.elements("phone-inbox__link")[1]!.props.onClick();
    card.elements("phone-inbox__link")[2]!.props.onClick();
    expect(calendar).toHaveBeenCalledWith(makeItem(), "cal-fixture-1");
    expect(followup).toHaveBeenCalledWith(makeItem(), "followup-fixture-1");
    expect(decision).toHaveBeenCalledWith(makeItem(), "card-fixture-1");
    expect(card.markup()).not.toContain("href=");
    expect(card.markup()).not.toContain("overseer://");
  });

  test("says how a job stands and opens its conversation", async () => {
    const opened = mock((_item: PhoneInboxItem, _sessionId: string) => {});
    for (const [status, label] of [
      ["finished", "Job finished"],
      ["failed", "Job not finished"],
      ["needs_decision", "Job needs you"],
    ] as const)
      expect(renderToStaticMarkup(<PhoneInboxItemCard item={job(status)} />)).toContain(label);

    const card = createItemHarness({ item: job("finished"), onOpenConversation: opened });
    card.elements("phone-inbox__link").at(-1)!.props.onClick();
    expect(opened).toHaveBeenCalledWith(job("finished"), "session-fixture-1");
  });

  test("shows the end of a job that says nothing of how it stands as any other", async () => {
    const { job: _, ...stopped } = { ...job("finished"), summary: "**Stopped** by you." };
    // Formatted text is loaded when it is first shown, and this waits for it.
    const { prelude } = await prerender(
      <PhoneInboxItemCard item={stopped} onOpenConversation={() => {}} />,
    );
    const html = await new Response(prelude).text();
    expect(html).toContain("<strong>Stopped</strong>");
    expect(html).not.toContain("**");
    expect(html).toContain("Show in conversation");
    expect(html).not.toContain("High");
  });

  test("shows failure alerts and retries the failed action with fresh state", async () => {
    let attempt = 0;
    const onAction = mock(async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, reason: "Errand already closed." };
      return { ok: true };
    });
    const card = createItemHarness({ item: makeItem(), onAction });
    card.pressAction("act-callback");
    await card.settle();
    card.render();
    expect(card.markup()).toContain('role="alert"');
    expect(card.markup()).toContain("Errand already closed.");
    expect(card.element("phone-inbox__retry").props.disabled).toBe(false);
    expect(
      card.elements("phone-inbox__action").every((button) => button.props.disabled === false),
    ).toBe(true);

    card.pressRetry();
    await card.settle();
    card.render();
    expect(onAction).toHaveBeenCalledTimes(2);
    expect(card.markup()).not.toContain("Errand already closed.");
    expect(card.markup()).not.toContain('role="alert"');
    expect(card.markup()).toContain("Callback requested.");
  });

  test("surfaces thrown errors and falls back to a clear message", async () => {
    const thrown = createItemHarness({
      item: makeItem(),
      onReview: async () => {
        throw new Error("Store is locked");
      },
    });
    thrown.pressReview();
    await thrown.settle();
    thrown.render();
    expect(thrown.markup()).toContain("Store is locked");
    expect(thrown.markup()).toContain('role="alert"');

    const fallback = createItemHarness({
      item: makeItem(),
      onDelete: async () => {
        throw new Error("   ");
      },
    });
    fallback.pressDelete();
    await fallback.settle();
    fallback.render();
    expect(fallback.markup()).toContain("Could not delete this item.");
  });

  test("disables action buttons when no callback is supplied and does not run locked items", async () => {
    const noHandler = createItemHarness({ item: makeItem() });
    expect(noHandler.elements("phone-inbox__action").every((button) => button.props.disabled)).toBe(
      true,
    );

    const onAction = mock(async () => {});
    const expired = createItemHarness({ item: makeItem({ state: "expired" }), onAction });
    expired.pressAction("act-correct");
    await expired.settle();
    expect(onAction).not.toHaveBeenCalled();

    const acted = createItemHarness({ item: makeItem({ state: "acted" }), onAction });
    acted.pressAction("act-correct");
    await acted.settle();
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("phone-inbox.css theme and accessibility checks", () => {
  test("uses shared theme tokens, responsive rules and focus styling", async () => {
    const css = await Bun.file(new URL("./phone-inbox.css", import.meta.url)).text();
    const theme = await Bun.file(new URL("./theme.css", import.meta.url)).text();

    expect(css).toContain(".phone-inbox {");
    expect(css).toContain("var(--t3-focus)");
    expect(css).toContain("var(--t3-danger)");
    expect(css).toContain("var(--t3-foreground-muted)");
    expect(css).toContain("@media (max-width: 640px)");
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain(":focus-visible");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);

    const themeTokens = new Set(theme.match(/--t3-[a-z0-9-]+/g) ?? []);
    for (const token of css.match(/--t3-[a-z0-9-]+/g) ?? []) {
      expect(themeTokens.has(token), `${token} must exist in theme.css`).toBe(true);
    }
  });
});
