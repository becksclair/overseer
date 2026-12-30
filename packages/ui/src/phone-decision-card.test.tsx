import type {
  PhoneDecisionCard as PhoneDecisionCardState,
  PhoneDecisionReplyRequest,
  PhoneDecisionReplyResponse,
} from "@overseer/protocol";
import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PhoneDecisionCard,
  describePhoneDecisionUrgency,
  type PhoneDecisionCardProps,
} from "./phone-decision-card.tsx";
import { mountComponent } from "./component-fixture.ts";

const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2020-01-01T00:00:00.000Z";

const baseCard: PhoneDecisionCardState = {
  cardId: "card-fixture-1",
  errandId: "errand-fixture-1",
  sessionId: "session-fixture-1",
  revision: 2,
  title: "Approve repair quote?",
  question: "Taller Norte quoted 95 € (above the 80 € cap). Proceed?",
  lockScreenPrompt: "Phone errand needs your decision",
  urgency: "high",
  state: "pending",
  options: [
    { id: "opt-yes", label: "Approve 95 €", kind: "yes", value: "Approve 95 EUR" },
    { id: "opt-no", label: "Decline", kind: "no", value: "Cancel repair" },
    { id: "opt-other", label: "Ask for a cheaper quote", kind: "other" },
  ],
  allowFreeText: true,
  createdAt: "2026-12-19T10:00:00.000Z",
  expiresAt: FUTURE,
  singleUseNonce: "nonce-fixture-abc",
};

const renderCard = (
  card: PhoneDecisionCardState = baseCard,
  overrides: Partial<PhoneDecisionCardProps> = {},
) =>
  renderToStaticMarkup(
    <PhoneDecisionCard
      card={card}
      onReply={async () => ({ ok: true, status: "accepted" })}
      {...overrides}
    />,
  );

function createCardHarness(initialProps: PhoneDecisionCardProps) {
  const card = mountComponent(PhoneDecisionCard, initialProps);
  return {
    ...card,
    pressOption(optionId: string) {
      const radio = card
        .elements("phone-decision-card__radio")
        .find((element) => element.props.value === optionId);
      if (!radio) throw new Error(`No radio for ${optionId}`);
      card.fire(radio, "onChange", { target: { value: optionId } });
    },
    typeFreeText: (value: string) =>
      card.fire("phone-decision-card__textarea", "onChange", { target: { value } }),
    pressSubmit: () => card.fire("phone-decision-card__form", "onSubmit", { preventDefault() {} }),
  };
}

describe("describePhoneDecisionUrgency", () => {
  test("labels and tones every urgency", () => {
    expect(describePhoneDecisionUrgency("high")).toEqual({ label: "High urgency", tone: "high" });
    expect(describePhoneDecisionUrgency("normal")).toEqual({
      label: "Normal urgency",
      tone: "normal",
    });
    expect(describePhoneDecisionUrgency("low")).toEqual({ label: "Low urgency", tone: "low" });
  });
});

describe("PhoneDecisionCard rendering", () => {
  test("renders the card, urgency, yes/no/other options, free text and a disabled submit button", () => {
    const html = renderToStaticMarkupPending();
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Approve repair quote?"');
    expect(html).toContain('<h3 class="phone-decision-card__title">Approve repair quote?</h3>');
    expect(html).toContain("High urgency");
    expect(html).toContain("Taller Norte quoted 95 € (above the 80 € cap). Proceed?");
    expect(html).toContain('data-card-id="card-fixture-1"');
    expect(html).toContain('data-revision="2"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('data-urgency="high"');
    expect(html).toContain('type="radio"');
    expect(html).toMatch(/name="_R_[^"]*-option"/);
    expect(html).toContain("Approve 95 €");
    expect(html).toContain("Decline");
    expect(html).toContain("Ask for a cheaper quote");
    expect(html).toContain(">Yes</span>");
    expect(html).toContain(">No</span>");
    expect(html).toContain(">Other</span>");
    expect(html).toContain("Choose a reply");
    expect(html).toContain("Your reply");
    expect(html).toContain('placeholder="Type a reply…"');
    expect(html).toMatch(/maxlength="600"/i);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Send reply<\/span><\/button>/s);
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("href=");
  });

  test("says when it was asked, because it can wait for days", () => {
    const asked = new Date();
    asked.setDate(asked.getDate() - 1);
    const markup = renderCard({ ...baseCard, createdAt: asked.toISOString() });
    expect(markup).toContain(`Asked <time dateTime="${asked.toISOString()}">yesterday, `);
  });

  test("escapes the question and title as text", () => {
    const html = renderCard({
      ...baseCard,
      title: 'Quote <b>check</b> & "approval"',
      question: 'Proceed with <img src=x onerror=alert(1)> & "yes"?',
    });
    expect(html).toContain("Quote &lt;b&gt;check&lt;/b&gt; &amp; &quot;approval&quot;");
    expect(html).toContain(
      "Proceed with &lt;img src=x onerror=alert(1)&gt; &amp; &quot;yes&quot;?",
    );
    expect(html).not.toContain("<img");
  });

  test("omits the free text box when allowFreeText is false", () => {
    const html = renderCard({ ...baseCard, allowFreeText: false });
    expect(html).not.toContain("Your reply");
    expect(html).not.toContain("phone-decision-card__textarea");
    expect(html).toContain("Send reply");
  });

  test("renders answered cards with the selected option or free text and no controls", () => {
    const selectedHtml = renderCard({
      ...baseCard,
      state: "answered",
      answeredAt: "2026-12-19T10:05:00.000Z",
      selectedOptionId: "opt-yes",
    });
    expect(selectedHtml).toContain("Answered.");
    expect(selectedHtml).toContain("Selected");
    expect(selectedHtml).toContain("Approve 95 €");
    expect(selectedHtml).not.toContain("<input");
    expect(selectedHtml).not.toContain("<textarea");
    expect(selectedHtml).not.toContain("<button");

    const freeTextHtml = renderCard({
      ...baseCard,
      state: "answered",
      answeredAt: "2026-12-19T10:05:00.000Z",
      freeTextReply: "Ask for Tuesday morning",
    });
    expect(freeTextHtml).toContain("Ask for Tuesday morning");
    expect(freeTextHtml).toContain("Reply");
    expect(freeTextHtml).not.toContain("<input");
  });

  test("renders expired and superseded cards without interactive controls", () => {
    const expired = renderCard({ ...baseCard, state: "expired" });
    expect(expired).toContain("This decision expired.");
    expect(expired).not.toContain("<input");
    expect(expired).not.toContain("<button");

    const superseded = renderCard({ ...baseCard, state: "superseded" });
    expect(superseded).toContain("This decision was superseded by a newer update.");
    expect(superseded).not.toContain("<input");
    expect(superseded).not.toContain("<button");
  });

  test("disables all controls when the card timestamp has already expired", () => {
    const html = renderCard({ ...baseCard, expiresAt: PAST });
    expect(html).toContain("This decision expired.");
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
    expect(html).toMatch(/<input[^>]*type="radio"[^>]*disabled=""/);
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Send reply<\/span><\/button>/s);
  });

  test("disables all controls and explains stale or host-disabled cards", () => {
    const stale = renderCard(baseCard, { stale: true });
    expect(stale).toContain("This decision is out of date.");
    expect(stale).toContain('data-state="pending"');
    expect(stale).toMatch(/<fieldset[^>]*disabled=""/);
    expect(stale).toMatch(/<button[^>]*disabled=""[^>]*>.*?Send reply<\/span><\/button>/s);

    const disabled = renderCard(baseCard, { disabled: true });
    expect(disabled).toContain("Replies are currently unavailable.");
    expect(disabled).toMatch(/<fieldset[^>]*disabled=""/);
    expect(disabled).toMatch(/<button[^>]*disabled=""[^>]*>.*?Send reply<\/span><\/button>/s);
  });

  test("marks a focused card", () => {
    const html = renderCard(baseCard, { focused: true });
    expect(html).toContain("phone-decision-card--focused");
    expect(html).toContain('data-focused="true"');
  });
});

function renderToStaticMarkupPending(): string {
  return renderCard();
}

describe("PhoneDecisionCard interactions", () => {
  test("submits a selected yes option once and locks while the reply is pending", async () => {
    const replies: Array<{ card: PhoneDecisionCardState; request: PhoneDecisionReplyRequest }> = [];
    let resolveReply: ((value: PhoneDecisionReplyResponse) => void) | undefined;
    const onReply = mock((card: PhoneDecisionCardState, request: PhoneDecisionReplyRequest) => {
      replies.push({ card, request });
      return new Promise<PhoneDecisionReplyResponse>((resolve) => {
        resolveReply = resolve;
      });
    });
    const card = createCardHarness({ card: baseCard, onReply });

    card.pressOption("opt-yes");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(false);
    card.pressSubmit();
    expect(card.markup()).toContain("Sending reply…");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(true);
    expect(card.element("phone-decision-card__radio").props.disabled).toBe(true);
    expect(card.element("phone-decision-card__textarea").props.disabled).toBe(true);

    card.pressSubmit();
    expect(onReply).toHaveBeenCalledTimes(1);
    resolveReply?.({ ok: true, status: "accepted" });
    await card.settle();
    card.render();

    expect(replies).toHaveLength(1);
    expect(replies[0]!.card.cardId).toBe("card-fixture-1");
    const request = replies[0]!.request;
    expect(request.cardId).toBe("card-fixture-1");
    expect(request.revision).toBe(2);
    expect(request.singleUseNonce).toBe("nonce-fixture-abc");
    expect(request.selectedOptionId).toBe("opt-yes");
    expect("freeTextReply" in request).toBe(false);
    expect(request.clientRequestId.length).toBeGreaterThan(0);
    expect(card.markup()).toContain("Reply sent.");
    expect(card.hasElement("phone-decision-card__radio")).toBe(false);
    expect(card.hasElement("phone-decision-card__submit")).toBe(false);
  });

  test("sends trimmed free text alone and combined with an option", async () => {
    const requests: PhoneDecisionReplyRequest[] = [];
    const onReply = async (_card: PhoneDecisionCardState, request: PhoneDecisionReplyRequest) => {
      requests.push(request);
      return { ok: true, status: "accepted" } satisfies PhoneDecisionReplyResponse;
    };

    const freeTextOnly = createCardHarness({ card: baseCard, onReply });
    freeTextOnly.typeFreeText("   Ask for Tuesday morning   ");
    expect(freeTextOnly.element("phone-decision-card__submit").props.disabled).toBe(false);
    freeTextOnly.pressSubmit();
    await freeTextOnly.settle();
    freeTextOnly.render();
    expect(requests[0]!.freeTextReply).toBe("Ask for Tuesday morning");
    expect(requests[0]!.selectedOptionId).toBeUndefined();

    const combined = createCardHarness({ card: baseCard, onReply });
    combined.pressOption("opt-other");
    combined.typeFreeText("  Maybe tomorrow?  ");
    combined.pressSubmit();
    await combined.settle();
    combined.render();
    expect(requests[1]!.selectedOptionId).toBe("opt-other");
    expect(requests[1]!.freeTextReply).toBe("Maybe tomorrow?");
    expect(requests[1]!.clientRequestId).not.toBe(requests[0]!.clientRequestId);
  });

  test("requires free text when the Other option is selected", async () => {
    const onReply = mock(async () => ({ ok: true, status: "accepted" as const }));
    const card = createCardHarness({ card: baseCard, onReply });
    card.pressOption("opt-other");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(true);
    expect(card.markup()).toContain("Add a reply for the Other option to send.");
    card.pressSubmit();
    await card.settle();
    expect(onReply).not.toHaveBeenCalled();

    card.typeFreeText("Ask for Tuesday");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(false);
    expect(card.markup()).not.toContain("Add a reply for the Other option to send.");
    card.pressSubmit();
    await card.settle();
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  test("keeps blank free text disabled and ignores empty submissions", async () => {
    const onReply = mock(async () => ({ ok: true, status: "accepted" as const }));
    const card = createCardHarness({ card: baseCard, onReply });
    card.typeFreeText("    ");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(true);
    card.pressSubmit();
    await card.settle();
    card.render();
    expect(onReply).not.toHaveBeenCalled();
  });

  test("surfaces a failure, offers Retry, and reuses the same client request id", async () => {
    const requests: PhoneDecisionReplyRequest[] = [];
    let attempt = 0;
    const onReply = async (_card: PhoneDecisionCardState, request: PhoneDecisionReplyRequest) => {
      requests.push(request);
      attempt += 1;
      if (attempt === 1) throw new Error("Control socket closed");
      return { ok: true, status: "accepted" } satisfies PhoneDecisionReplyResponse;
    };
    const card = createCardHarness({ card: baseCard, onReply });

    card.pressOption("opt-no");
    card.pressSubmit();
    await card.settle();
    card.render();
    expect(card.markup()).toContain('role="alert"');
    expect(card.markup()).toContain("Control socket closed");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(false);
    expect(card.markup()).toContain(">Retry</span>");

    card.pressSubmit();
    expect(card.markup()).not.toContain("Control socket closed");
    await card.settle();
    card.render();
    expect(attempt).toBe(2);
    expect(requests[1]!.clientRequestId).toBe(requests[0]!.clientRequestId);
    expect(card.markup()).toContain("Reply sent.");
    expect(card.markup()).not.toContain('role="alert"');
  });

  test("shows invalid responses as retryable errors and clears the error when edited", async () => {
    const requests: PhoneDecisionReplyRequest[] = [];
    let attempt = 0;
    const onReply = async (_card: PhoneDecisionCardState, request: PhoneDecisionReplyRequest) => {
      requests.push(request);
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          status: "invalid",
          note: "Reply must be shorter.",
        } satisfies PhoneDecisionReplyResponse;
      }
      return { ok: true, status: "accepted" } satisfies PhoneDecisionReplyResponse;
    };
    const card = createCardHarness({ card: baseCard, onReply });
    card.pressOption("opt-yes");
    card.pressSubmit();
    await card.settle();
    card.render();
    expect(card.markup()).toContain("Reply must be shorter.");
    expect(card.element("phone-decision-card__submit").props.disabled).toBe(false);

    card.typeFreeText("Shorter");
    expect(card.markup()).not.toContain("Reply must be shorter.");
    expect(card.markup()).toContain(">Send reply</span>");
    card.pressSubmit();
    await card.settle();
    card.render();
    expect(requests[1]!.clientRequestId).not.toBe(requests[0]!.clientRequestId);
  });

  test("treats already_answered, stale, expired and not_found responses as terminal", async () => {
    const cases: Array<{
      status: "already_answered" | "stale" | "expired" | "not_found";
      expected: string;
    }> = [
      { status: "already_answered", expected: "This decision was already answered." },
      { status: "stale", expected: "This decision has changed." },
      { status: "expired", expected: "This decision has expired." },
      { status: "not_found", expected: "This decision is no longer available." },
    ];
    for (const entry of cases) {
      const onReply = mock(
        async () =>
          ({
            ok: false,
            status: entry.status,
          }) satisfies PhoneDecisionReplyResponse,
      );
      const card = createCardHarness({ card: baseCard, onReply });
      card.pressOption("opt-yes");
      card.pressSubmit();
      await card.settle();
      card.render();
      expect(card.markup()).toContain(entry.expected);
      expect(card.hasElement("phone-decision-card__radio")).toBe(false);
      expect(card.hasElement("phone-decision-card__submit")).toBe(false);
      expect(card.hasElement("phone-decision-card__form")).toBe(false);
      expect(onReply).toHaveBeenCalledTimes(1);
    }
  });
});

describe("phone-decision-card.css theme and accessibility checks", () => {
  test("uses shared theme tokens, responsive rules and styled native controls", async () => {
    const css = await Bun.file(new URL("./phone-decision-card.css", import.meta.url)).text();
    const theme = await Bun.file(new URL("./theme.css", import.meta.url)).text();

    expect(css).toContain(".phone-decision-card {");
    expect(css).toContain("color-scheme: inherit;");
    expect(css).toContain("var(--t3-focus)");
    expect(css).toContain("var(--t3-danger)");
    expect(css).toContain("var(--t3-input)");
    expect(css).toContain("var(--t3-input-border)");
    expect(css).toContain(".phone-decision-card__radio");
    expect(css).toContain("accent-color");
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
