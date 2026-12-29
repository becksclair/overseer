import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { elementTree, mountComponent, recordRoots } from "./component-fixture.ts";
import { createOwnCards } from "./own-cards.ts";

const roots = recordRoots();
const { DraftCard, mountDraftCard, parseDraftEdit } = await import("./draft-card.tsx");

const pending = {
  state: "pending" as const,
  draftId: "daemon:draft:fixture",
  taskId: "task",
  revision: 1,
  revisionHash: "a".repeat(64),
  expiresAt: Date.now() + 60_000,
  recipient: { name: "ليلى  王", address: "+1  555 010 1234" },
  channel: "Team  chat",
  body: "First  line\n\n  <second> & last",
};
const actions = { edit: async () => {}, respond: async () => {} };

test("only clearing the subject removes it and invalid edits never become shorter messages", () => {
  const body = "  First\r\n\tLast  ";
  expect(parseDraftEdit("", body).data).toEqual({ body });
  expect(parseDraftEdit("Gate  B", body).data).toEqual({ subject: "Gate  B", body });
  for (const subject of ["  ", "Gate\nB", "a".repeat(501)]) {
    expect(parseDraftEdit(subject, body).success).toBe(false);
  }
  expect(parseDraftEdit("", "a".repeat(20_001)).success).toBe(false);
});

test("the name, address and channel have separate, verbatim fields even without a subject", () => {
  const html = renderToStaticMarkup(<DraftCard draft={pending} actions={actions} />);
  expect(html).toContain(
    '<dt>To</dt><dd class="action-approval-card__verbatim" dir="auto">ليلى  王</dd>',
  );
  expect(html).toContain(
    '<dt>Address</dt><dd class="action-approval-card__verbatim" dir="auto"><code>+1  555 010 1234</code></dd>',
  );
  expect(html).toContain(
    '<dt>Channel</dt><dd class="action-approval-card__verbatim" dir="auto">Team  chat</dd>',
  );
  expect(html).not.toContain("Subject");
  expect(html).toContain("First  line\n\n  &lt;second&gt; &amp; last");
});

test("the revised subject and whole multiline body appear as text alongside fresh actions", () => {
  const draft = {
    ...pending,
    revision: 2,
    revisionHash: "b".repeat(64),
    subject: "Gate  B",
    body: "  👩‍⚕️\n\t" + "語".repeat(1000) + "\n",
  };
  const html = renderToStaticMarkup(<DraftCard draft={draft} actions={actions} />);
  expect(html).toContain(
    '<dt>Subject</dt><dd class="action-approval-card__verbatim" dir="auto">Gate  B</dd>',
  );
  expect(html).toContain(`<p class="draft-card__body" dir="auto">${draft.body}</p>`);
  for (const action of ["Send", "Edit", "Cancel"]) expect(html).toContain(`>${action}</button>`);
});

/** The cards that the mounted host shows, whose node is a list. */
const shown = () =>
  (roots.last().nodes.at(-1) as unknown as unknown[])
    .flatMap((node) => Array.from(elementTree(node)))
    .map(({ props }) => props);

test("typed text outlasts the draft on this screen, and nothing outlasts signing out", () => {
  const host = { hidden: true } as HTMLElement;
  const card = mountDraftCard(
    host,
    createOwnCards(() => {}),
    actions,
  );
  card.show(pending);
  shown()[0]!.onEdit(pending.draftId, true);
  card.show(null);
  expect(host.hidden).toBe(false);
  expect(shown()).toMatchObject([{ draft: pending, decided: expect.any(String) }]);

  // Another draft comes next to it.
  const next = { ...pending, draftId: "daemon:draft:next" };
  card.show(next);
  expect(shown().map(({ draft }) => draft.draftId)).toEqual([pending.draftId, next.draftId]);
  shown()[0]!.onEdit(pending.draftId, false);
  expect(shown().map(({ draft }) => draft.draftId)).toEqual([next.draftId]);

  shown()[0]!.onEdit(next.draftId, true);
  card.forget();
  expect(host.hidden).toBe(true);
  expect(shown()).toEqual([]);
});

test.each(["before", "after"])(
  "a refusal that comes %s the draft is open again is not on it, and the typed text is",
  async (when) => {
    const refusals: (() => void)[] = [];
    const edit = () =>
      new Promise<void>((_, reject) => {
        refusals.push(() => reject(new Error("Nothing was saved.")));
      });
    const card = mountComponent(
      DraftCard,
      { draft: pending, actions: { ...actions, edit }, opening: 1 } as Parameters<
        typeof DraftCard
      >[0],
      { effects: true },
    );
    const button = (label: string) =>
      [...elementTree(card.tree())].find(({ props }) => props.children === label)!;
    const body = () => [...elementTree(card.tree())].findLast(({ type }) => type === "textarea")!;
    const save = () => {
      const form = [...elementTree(card.tree())].find(({ type }) => type === "form")!;
      card.fire(form, "onSubmit", { preventDefault() {} });
    };
    const refuse = async (answer: number) => {
      refusals[answer]!();
      await card.settle();
      card.render();
    };
    card.fire(button("Edit"), "onClick");
    card.fire(body(), "onChange", { target: { value: "Typed here" } });
    save();
    expect(button("Save edits").props.disabled).toBe(true);

    if (when === "before") await refuse(0);
    card.setProps({ opening: 2 });
    expect(card.markup()).not.toContain("Nothing was saved.");
    expect(button("Save edits").props.disabled).toBe(false);
    save();
    expect(refusals).toHaveLength(2);
    // It does not free the buttons of the answer that is under way now either.
    if (when === "after") await refuse(0);
    expect(card.markup()).not.toContain("Nothing was saved.");
    expect(button("Save edits").props.disabled).toBe(true);
    expect(body().props.value).toBe("Typed here");

    await refuse(1);
    expect(card.markup()).toContain("Nothing was saved.");
    expect(button("Save edits").props.disabled).toBe(false);
  },
);
