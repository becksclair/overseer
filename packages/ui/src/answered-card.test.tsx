/** Where the error of an answer is told: on its card, or elsewhere in the app once that has gone. */
import { beforeEach, expect, test } from "bun:test";
import type { StillUp } from "./answered-card.ts";
import { elementTree, recordRoots } from "./component-fixture.ts";

const roots = recordRoots();
const { mountActionApprovalCard } = await import("./action-approval-card.tsx");
const { mountDraftCard } = await import("./draft-card.tsx");
const { mountReminderCreateCard } = await import("./reminder-create-card.tsx");
const { mountReminderMoveCard } = await import("./reminder-move-card.tsx");
const { mountReminderPauseCard } = await import("./reminder-pause-card.tsx");
beforeEach(() => roots.reset());

type Card = (Record<string, unknown> & { state: string }) | null;
/** Mounts a card of one kind. `button` is what is on the screen now, and can be pressed later. */
type Place = { show(card: Card): void; button(): () => StillUp };
const rendered = () =>
  [...elementTree(roots.last().nodes.at(-1))].find(
    ({ props }) => "respond" in props || "actions" in props,
  )!;
const waiting = { state: "pending", taskId: "task", expiresAt: Date.now() + 60_000 };

function approvals(mount: (host: HTMLElement, respond: never) => { show(card: never): void }) {
  return (): Place => {
    let stillUp: StillUp;
    const respond = async (_card: unknown, _decision: unknown, up: StillUp) => void (stillUp = up);
    const { show } = mount({} as HTMLElement, respond as never);
    return {
      show: (card) => show(card as never),
      button() {
        const { respond: press } = rendered().props;
        return () => {
          void press({}, "approve");
          return stillUp;
        };
      },
    };
  };
}
function drafts(name: "respond" | "edit") {
  return (): Place => {
    let stillUp: StillUp;
    const sends = async (_card: unknown, _what: unknown, up: StillUp) => void (stillUp = up);
    const { show } = mountDraftCard({} as HTMLElement, { respond: sends, edit: sends });
    return {
      show: (card) => show(card as never),
      button() {
        const press = rendered().props.actions[name];
        return () => {
          void press({}, "send");
          return stillUp;
        };
      },
    };
  };
}

const one = { ...waiting, approvalId: "one" };
const written = { ...waiting, draftId: "one", revisionHash: "first" };
test.each<[string, () => Place, NonNullable<Card>, Card]>([
  ["an action", approvals(mountActionApprovalCard), one, { ...one, approvalId: "two" }],
  ["a pause", approvals(mountReminderPauseCard), one, { ...one, approvalId: "two" }],
  ["a new reminder", approvals(mountReminderCreateCard), one, { ...one, approvalId: "two" }],
  ["a moved reminder", approvals(mountReminderMoveCard), one, { ...one, approvalId: "two" }],
  ["a draft", drafts("respond"), written, { ...written, revisionHash: "second" }],
  ["an edit", drafts("edit"), written, { ...written, revisionHash: "second" }],
])("the card of %s tells its error only while it is up", (_, mount, card, other) => {
  const place = mount();
  const answered = () => {
    place.show(null);
    place.show(card);
    return place.button()();
  };
  const stays = answered();
  expect(stays()).toBe(true);
  // The daemon can send it once more, with a new warning for example.
  place.show({ ...card });
  expect(stays()).toBe(true);

  // React can still have the old card on the screen when another one has come.
  const press = place.button();
  place.show(other);
  expect(press()()).toBe(false);

  for (const next of [null, other, { ...card, state: "resolved" }]) {
    const gone = answered();
    place.show(next);
    expect(gone()).toBe(false);
    // It comes back without what it had shown, and shows what goes wrong from then on.
    place.show(card);
    expect(gone()).toBe(false);
    expect(place.button()()()).toBe(true);
  }
});

/** What tells React, or a draft that stays for its text, that this is another opening. */
const openingNow = () => {
  const { key, props } = rendered();
  return `${key} ${props.opening}`;
};
test.each([
  ["an action", approvals(mountActionApprovalCard), one],
  ["a pause", approvals(mountReminderPauseCard), one],
  ["a new reminder", approvals(mountReminderCreateCard), one],
  ["a moved reminder", approvals(mountReminderMoveCard), one],
  ["a draft", drafts("respond"), written],
])("the card of %s starts afresh when it comes back, and only then", (_, mount, card) => {
  const place = mount();
  place.show(card);
  const first = openingNow();
  for (const same of [{ ...card }, { ...card, state: "resolved" }]) {
    place.show(same);
    expect(openingNow()).toBe(first);
  }
  place.show(null);
  place.show(card);
  expect(openingNow()).not.toBe(first);
});
