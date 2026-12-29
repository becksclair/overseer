/**
 * What the cards of an app say about themselves: whether they wait for the owner, and where the
 * error of an answer is told, which is on the card or elsewhere in the app once that has gone.
 */
import { beforeEach, expect, mock, test } from "bun:test";
import { type OwnCards, type StillUp, createOwnCards } from "./own-cards.ts";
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

function approvals(
  mount: (host: HTMLElement, ownCards: OwnCards, respond: never) => { show(card: never): void },
) {
  return (): Place => {
    let stillUp: StillUp;
    const respond = async (_card: unknown, _decision: unknown, up: StillUp) => void (stillUp = up);
    const { show } = mount(
      {} as HTMLElement,
      createOwnCards(() => {}),
      respond as never,
    );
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
    const { show } = mountDraftCard(
      {} as HTMLElement,
      createOwnCards(() => {}),
      {
        respond: sends,
        edit: sends,
      },
    );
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

test("every card that an app can mount says when it waits, and when it does no more", async () => {
  const ui: Record<string, unknown> = await import("./index.ts");
  // A new kind of card is in this list without anybody adding it.
  const mounts = Object.entries(ui).filter(([name]) => /^mount\w+Card$/.test(name));
  expect(mounts.length).toBeGreaterThanOrEqual(5);
  for (const [name, mount] of mounts) {
    const onChange = mock(() => {});
    const ownCards = createOwnCards(onChange);
    const { show, clearPending } = (mount as typeof mountReminderMoveCard)(
      { dataset: {} } as HTMLElement,
      ownCards,
      async () => {},
    );
    const card = { ...waiting, approvalId: "one", draftId: "one", revisionHash: "first", args: {} };
    /** The app is told of each change, when it can already read it. */
    const says = (change: () => void) => {
      const before = onChange.mock.calls.length;
      change();
      expect([name, onChange.mock.calls.length > before]).toEqual([name, true]);
      return { waiting: ownCards.waiting(), isThere: ownCards.has("one") };
    };
    const waits = { waiting: ["one"], isThere: true };
    const gone = { waiting: [], isThere: false };
    const asks = () => says(() => show(card as never));
    expect(asks()).toEqual(waits);
    // It says what became of it, and nothing is left to answer.
    expect(says(() => show({ ...card, state: "resolved" } as never))).toEqual({
      waiting: [],
      isThere: true,
    });
    for (const over of [
      () => show(null),
      () => clearPending("task"),
      () => clearPending(undefined),
      () => ownCards.remove("one"),
    ]) {
      expect(asks()).toEqual(waits);
      expect(says(over)).toEqual(gone);
    }
    expect(asks()).toEqual(waits);
    clearPending("another task");
    ownCards.remove("another card");
    expect(ownCards.waiting()).toEqual(["one"]);
  }
});

test("what waits is read from all places, and a card that is asked again is a new one there", () => {
  const seen: string[][] = [];
  const ownCards = createOwnCards(() => void seen.push(ownCards.waiting()));
  const [first, second] = [ownCards.place(() => {}), ownCards.place(() => {})];
  first.show("draft", true, "revision 1");
  second.show("question", true, "event 1");
  expect(seen).toEqual([["draft"], ["draft", "question"]]);
  const asked = second.opening();
  second.show("question", true, "event 1");
  expect(second.opening()).toBe(asked);
  // Asked again before the last one was taken away, or after it.
  second.show("question", true, "event 2");
  expect(second.opening()).toBe(asked + 1);
  second.show(undefined, true);
  expect(ownCards.waiting()).toEqual(["draft"]);
  second.show("question", true, "event 2");
  expect(second.opening()).toBe(asked + 2);
});
