import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import {
  alertedCard,
  type ConversationCard,
  type PhoneInboxItem,
  type VoiceLocale,
} from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { enrollPhone } from "./brain-driver-daemon.ts";
import { task as request } from "./brain-driver-fixture.ts";
import { CardAlerts } from "./card-alerts.ts";
import {
  HOW_TO_ANSWER,
  notOnePerson,
  orderWaits,
  ownToolWaits,
  type Reason,
  YOUR_REQUEST,
} from "./card-reasons.ts";
import { saveJobItem } from "./job-items.ts";
import { Ledger } from "./ledger.ts";
import { recordSources } from "./source-labels.ts";

ownClock();
const cleanups: Array<() => unknown> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const MAC = "desktop:0b0f6f0e-5a55-4d0c-9d0f-2f7a5f4f1c11";
const SECOND = 1_000;
/** Until an app had the time to say that the owner has the card in front of them. */
const SEEN = 3 * SECOND;

/**
 * What the owner's devices are alerted to, without the daemon around it. The phones get cards, and
 * all but one, at first the work phone, also results.
 */
function setup(given: { phones?: readonly string[]; ledger?: Ledger } = {}) {
  const phones = [...(given.phones ?? ["phone"])];
  const ledger = given.ledger ?? new Ledger(":memory:");
  if (!given.ledger) {
    ledger.operatorDriver = "brain";
    enrollPhone(ledger, "phone");
    enrollPhone(ledger, "tablet", "b".repeat(43));
    enrollPhone(ledger, "work-phone", "c".repeat(43));
    ledger.startSessionConnection("mac", "openai", "desktop");
    ledger.startSessionConnection("pocket", "openai", "android", undefined, "phone");
    ledger.startSessionConnection("table", "openai", "android", undefined, "tablet");
    cleanups.push(() => ledger.close());
  }
  const open = new Map<string, ConversationCard>();
  const state = {
    withheld: false,
    older: false,
    cardsOnly: "work-phone",
    calls: [] as string[],
    onChange: () => {},
  };
  /** The devices that have reported that they showed what is there. */
  const shown = new Set<string>();
  const alerts = new CardAlerts({
    ledger,
    read: (sessionId) => [...open.values()].filter((card) => card.sessionId === sessionId),
    isShared: () => !state.withheld,
    isOnOlderApp: () => state.older,
    phones: () => phones,
    resultPhones: () => phones.filter((phone) => phone !== state.cardsOnly),
    callsUp: () => state.calls,
    isAskedElsewhere: () => false,
    onChange: () => state.onChange(),
    shownBy: () => [...shown],
    onError(error) {
      throw error;
    },
  });
  cleanups.push(() => alerts.close());
  const all = () => ledger.phoneErrands.listInboxItems({ kind: "job_result" });
  const items = () => all().filter(alertedCard);
  const showCards = (recipient: string, idleMs?: number) =>
    alerts.asked(recipient, { showsCards: true, idleMs });
  return {
    ledger,
    alerts,
    state,
    phones,
    shows: (...recipients: string[]) => recipients.forEach((one) => shown.add(one)),
    items,
    showCards,
    raise(sessionId = "mac", more: Partial<ConversationCard> = {}) {
      const card = {
        sessionId,
        connectionEpoch: 1,
        cardId: "card",
        taskId: "task",
        kind: "action",
        card: {
          state: "pending",
          tool: "remove_watch_rule",
          reason: "Order two tickets for 24 euros.",
        },
        ...more,
      } as ConversationCard;
      open.set(card.cardId, card);
      alerts.changed(sessionId);
    },
    isOpen: () => open.size > 0,
    settle(sessionId = "mac") {
      open.clear();
      alerts.changed(sessionId);
    },
    /** The devices that show the notification now. */
    on: () =>
      [MAC, "phone", "work-phone", "tablet"].filter((recipient) =>
        all().some(
          (item: PhoneInboxItem) => item.state === "unread" && alerts.isFor(item, recipient),
        ),
      ),
    /** The result of a job that nobody has seen by now. */
    finish(task = "plan", sessionId = "mac", isJob = true) {
      const dedupeKey = `job:${task}:12`;
      saveJobItem(ledger, {
        sessionId,
        dedupeKey,
        title: "Plan the week",
        text: "Monday is free.",
        status: isJob ? "finished" : undefined,
      });
      alerts.result(sessionId, dedupeKey);
    },
    read: () =>
      all().forEach(({ itemId }) => ledger.phoneErrands.markInboxItemReviewed(itemId, "read")),
  };
}

test("a result on a withheld phone stays on that phone unless its sources are known", () => {
  const { ledger, alerts, finish, on, showCards } = setup({ phones: ["phone", "tablet"] });
  showCards(MAC);
  ledger.conversation.withhold("pocket");
  expect(ledger.conversation.isWithheld("pocket")).toBeTrue();
  recordSources(ledger.database, "pocket", "plan", "kept-out");
  finish("plan", "pocket");
  const item = ledger.phoneErrands.listInboxItems()[0]!;
  expect(alerts.mayShow(item, "phone")).toBeTrue();
  expect(alerts.mayShow(item)).toBeFalse();
  expect(alerts.mayShow(item, "tablet")).toBeFalse();
  expect(on()).toEqual(["phone"]);
  recordSources(ledger.database, "pocket", "tickets", []);
  finish("tickets", "pocket");
  const shared = ledger.phoneErrands
    .listInboxItems()
    .find(({ dedupeKey }) => dedupeKey === "job:tickets:12")!;
  expect(alerts.mayShow(shared)).toBeTrue();
  expect(alerts.mayShow(shared, "tablet")).toBeTrue();
  ledger.conversation.clear("pocket", 0, new Date().toISOString());
  expect(alerts.mayShow(item)).toBeFalse();
});

test("a withheld job saved after Reset still belongs to the phone that asked", async () => {
  const { ledger, alerts, finish, on, showCards } = setup({ phones: ["phone", "tablet"] });
  showCards(MAC);
  ledger.conversation.withhold("pocket");
  const ask = (id: string) => {
    const input = { ...request("pocket", 1, id, "Plan the week"), source: "android" };
    ledger.commitCommand(input);
    ledger.appendTaskEvent(id, {
      eventId: "done-" + id,
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: input.taskId,
      type: "TaskCompleted",
      payload: { summary: "Monday is free." },
    });
    return input.taskId;
  };
  const old = ask("plan");
  recordSources(ledger.database, "pocket", old, "kept-out");
  await Bun.sleep(1);
  ledger.conversation.clear("pocket", 0, new Date().toISOString());
  await Bun.sleep(1);
  finish(old, "pocket");
  const item = ledger.phoneErrands.listInboxItems()[0]!;
  expect(alerts.mayShow(item, "phone")).toBeTrue();
  expect(alerts.mayShow(item, "tablet")).toBeFalse();
  expect(alerts.mayShow(item)).toBeFalse();
  expect(on()).toEqual(["phone"]);
  const fresh = ask("new");
  finish(fresh, "pocket");
  const next = ledger.phoneErrands
    .listInboxItems()
    .find(({ dedupeKey }) => dedupeKey === "job:task-new:12")!;
  expect(alerts.mayShow(next, "tablet")).toBeTrue();
});

/** Overseer starts again after a result that may have been shown or read by then. */
async function restarted(given: {
  shownBy?: readonly string[];
  isRead?: boolean;
  phones?: readonly string[];
  results?: number;
}) {
  const first = setup();
  first.showCards(MAC, 0);
  for (let count = 0; count < (given.results ?? 1); count++) first.finish(`plan-${count}`);
  if (given.isRead) first.read();
  first.alerts.close();
  const second = setup({ ledger: first.ledger, phones: given.phones });
  second.shows(...(given.shownBy ?? []));
  second.alerts.start();
  /** Whom each change alerted, after the one at the start. */
  const changes: string[][] = [];
  second.state.onChange = () => changes.push(second.on());
  return { ...second, changes };
}
const question: Partial<ConversationCard> = {
  kind: "question",
  card: {
    questionId: "card",
    prompt: "Which time?",
    questions: [
      { header: "", question: "Which time?", options: [{ label: "Six", description: "" }] },
    ],
  },
};

describe("a card alerts", () => {
  test("the Mac they are using, then the phone once, and none after the answer", async () => {
    const { raise, settle, showCards, on, items } = setup();
    showCards(MAC, 2 * SECOND);
    raise();
    await Bun.sleep(SEEN - 100);
    expect(on()).toEqual([]);
    await Bun.sleep(200);
    expect(on()).toEqual([MAC]);
    await Bun.sleep(19 * SECOND);
    expect(on()).toEqual([MAC]);
    await Bun.sleep(2 * SECOND);
    expect(on()).toEqual([MAC, "phone"]);
    settle();
    expect(on()).toEqual([]);
    expect(items()).toMatchObject([{ state: "acted" }]);
    await Bun.sleep(60 * SECOND);
    expect(items()).toHaveLength(1);
  });

  test("the phone at once if they left the Mac a while ago", async () => {
    const { raise, showCards, on } = setup();
    showCards(MAC, 90 * SECOND);
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
    // Nor is the Mac alerted when they come back to it.
    showCards(MAC, 0);
    await Bun.sleep(60 * SECOND);
    expect(on()).toEqual(["phone"]);
  });

  test("the phone if they have just locked the Mac, unless a call is up there", async () => {
    const { raise, settle, finish, showCards, alerts, on, state } = setup();
    showCards(MAC, 0);
    alerts.asked(MAC, { showsCards: true, isLocked: true });
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
    settle();
    finish();
    expect(on()).toEqual(["phone"]);

    state.calls = ["mac"];
    finish("water");
    expect(on()).toEqual([MAC, "phone"]);
  });

  test("one device first, also for an update that is no result of a job", async () => {
    const { finish, showCards, on } = setup();
    showCards(MAC, 0);
    finish("moved", "mac", false);
    expect(on()).toEqual([MAC]);
  });

  test("the phone if the Mac's app does not run any more", async () => {
    const { raise, showCards, on } = setup();
    showCards(MAC, 0);
    await Bun.sleep(20 * SECOND);
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
  });

  test("the iPad while its app is in front of them, or has a call", async () => {
    const inFront = setup();
    inFront.alerts.attention({}, "tablet", { here: true, cards: [] });
    inFront.raise();
    await Bun.sleep(SEEN);
    expect(inFront.on()).toEqual(["tablet"]);

    const onCall = setup();
    onCall.showCards(MAC, 0);
    onCall.state.calls = ["table"];
    onCall.raise();
    await Bun.sleep(SEEN);
    expect(onCall.on()).toEqual(["tablet"]);
  });

  test("nobody while they have it in front of them, and the phone once they go", async () => {
    const { raise, alerts, on, items } = setup();
    const app = {};
    raise();
    alerts.attention(app, "tablet", { here: true, cards: ["card"] });
    await Bun.sleep(60 * SECOND);
    expect(items()).toEqual([]);
    alerts.gone(app);
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
  });

  test("nobody any more once it was seen, and no device a second time", async () => {
    const { raise, showCards, alerts, on, items } = setup();
    const app = {};
    showCards(MAC, 0);
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual([MAC]);
    alerts.attention(app, undefined, { here: true, cards: ["card"] });
    expect(items()).toMatchObject([{ state: "read" }]);
    await Bun.sleep(30 * SECOND);
    expect(on()).toEqual([]);
    // They looked away without an answer. The Mac has alerted them already.
    showCards(MAC, 0);
    alerts.attention(app, undefined, { here: false, cards: [] });
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
    alerts.attention(app, undefined, { here: true, cards: ["card"] });
    alerts.attention(app, undefined, { here: false, cards: [] });
    await Bun.sleep(60 * SECOND);
    expect(on()).toEqual([]);
  });

  test("the first device that runs if no phone can be woken", async () => {
    const { raise, showCards, on } = setup({ phones: [] });
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual([]);
    showCards("tablet");
    showCards(MAC, 90 * SECOND);
    expect(on()).toEqual(["tablet"]);
  });

  test("the phone after the iPad that showed it was removed", async () => {
    const { raise, alerts, on } = setup();
    alerts.attention({}, "tablet", { here: true, cards: [] });
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["tablet"]);
    alerts.revoked("tablet");
    expect(on()).toEqual([]);
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
  });

  test("every phone they carry, until one of them has the answer", async () => {
    const { raise, settle, on } = setup({ phones: ["phone", "work-phone"] });
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone", "work-phone"]);
    settle();
    expect(on()).toEqual([]);
  });

  test("the iPad after the only phone was removed", async () => {
    const { raise, showCards, alerts, phones, on } = setup();
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
    phones.length = 0;
    alerts.revoked("phone");
    await Bun.sleep(SEEN);
    showCards("tablet");
    expect(on()).toEqual(["tablet"]);
  });

  test("the iPad once the Mac that showed it was quit and no phone can be woken", async () => {
    const { raise, showCards, on } = setup({ phones: [] });
    showCards(MAC, 0);
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual([MAC]);
    // It still runs, so the iPad has nothing to add.
    for (let asked = 0; asked < 10; asked++) {
      showCards(MAC, 0);
      showCards("tablet");
      await Bun.sleep(5 * SECOND);
    }
    expect(on()).toEqual([MAC]);
    await Bun.sleep(20 * SECOND);
    showCards("tablet");
    expect(on()).toEqual([MAC, "tablet"]);
  });
});

describe("what the phone never showed, because it is off,", () => {
  for (const what of ["card", "result"] as const) {
    const start = async (given?: Parameters<typeof setup>[0]) => {
      const all = setup(given);
      all.showCards(MAC, 90 * SECOND);
      if (what === "card") all.raise();
      else all.finish();
      await Bun.sleep(5 * 60 * SECOND);
      return all;
    };

    test(`alerts them at the Mac once they are back, for a ${what}`, async () => {
      const { showCards, on, read, settle } = await start();
      expect(on()).toEqual(["phone"]);
      showCards(MAC, 5 * 60 * SECOND);
      expect(on()).toEqual(["phone"]);
      showCards(MAC, 2 * SECOND);
      expect(on()).toEqual([MAC, "phone"]);
      if (what === "card") settle();
      else read();
      expect(on()).toEqual([]);
    });

    test(`alerts nobody else if the phone did show it, for a ${what}`, async () => {
      const { showCards, on, shows } = await start();
      shows("phone");
      showCards(MAC, 2 * SECOND);
      expect(on()).toEqual(["phone"]);
    });
  }

  test("waits until the phone had its time", async () => {
    const { finish, showCards, on } = setup();
    showCards(MAC, 90 * SECOND);
    finish();
    await Bun.sleep(19 * SECOND);
    showCards(MAC, 0);
    expect(on()).toEqual(["phone"]);
    await Bun.sleep(2 * SECOND);
    showCards(MAC, 0);
    expect(on()).toEqual([MAC, "phone"]);
  });

  test("or an iPad that went to sleep, if no phone can be woken", async () => {
    const { finish, alerts, showCards, on } = setup({ phones: [] });
    showCards("tablet");
    alerts.attention({}, "tablet", { here: true, cards: [] });
    finish();
    expect(on()).toEqual(["tablet"]);
    await Bun.sleep(5 * 60 * SECOND);
    showCards(MAC, 0);
    expect(on()).toEqual([MAC, "tablet"]);
  });
});

const pluginCard = (language: VoiceLocale, args: object, says: Reason) =>
  ({
    card: { state: "pending", tool: "plugin_mcp_call", args, reason: says[language] },
  }) as Partial<ConversationCard>;

const speaksSpanish = ({ database }: Ledger) =>
  database.run(
    "UPDATE session_persona_snapshots SET snapshot_json=json_set(snapshot_json,'$.language','es-ES')",
  );

describe("the note of a card", () => {
  const LOCK_SCREEN: Record<VoiceLocale, string> = {
    en: "A job needs your decision.",
    "es-ES": "Un trabajo necesita tu decisión.",
    "it-IT": "Per un lavoro serve una tua decisione.",
  };
  const NO_NUMBER = notOnePerson({
    kind: "chat",
    service: "WhatsApp",
    recipient: { kind: "person", name: "Tollgate Roasters" },
    text: "One bag of Marlin, please.",
    attachments: [],
    hiddenCharacters: false,
  });
  const message = {
    plugin: "chat",
    mcpTool: "send_draft",
    message: {
      kind: "chat",
      recipient: { kind: "person", name: "Tollgate Roasters" },
      text: "One bag of Marlin, please.",
    },
  };
  const deletion = { plugin: "Overseer", mcpTool: "delete_reminder" };
  const order = { plugin: "Overseer", mcpTool: "ask_to_buy" };

  test.each<[string, VoiceLocale, object, Reason, string]>([
    [
      "a message",
      "en",
      message,
      NO_NUMBER,
      `A message to Tollgate Roasters is ready to be sent. ${NO_NUMBER.en}`,
    ],
    [
      "a message",
      "es-ES",
      message,
      NO_NUMBER,
      `Hay un mensaje para Tollgate Roasters listo para enviar. ${NO_NUMBER["es-ES"]}`,
    ],
    [
      "a tool of Overseer's own",
      "en",
      deletion,
      ownToolWaits(true),
      "Delete this reminder? This can change or delete something for good, so it needs your OK.",
    ],
    [
      "a tool of Overseer's own",
      "es-ES",
      deletion,
      ownToolWaits(true),
      "¿Eliminar este recordatorio? Esto puede cambiar o eliminar algo para siempre, así que necesita tu permiso.",
    ],
    [
      "an order",
      "en",
      order,
      orderWaits({
        en: "EUR 14.00 at Tollgate Roasters",
        "es-ES": "EUR 14.00 en Tollgate Roasters",
        "it-IT": "EUR 14.00 da Tollgate Roasters",
      }),
      "Buy this? An order is ready: EUR 14.00 at Tollgate Roasters. If you approve, it is placed once. If you do not, nothing is bought.",
    ],
  ])("for %s says what waits, then why (%s)", async (_what, language, args, says, text) => {
    const { raise, items, ledger } = setup();
    if (language === "es-ES") speaksSpanish(ledger);
    raise("mac", pluginCard(language, args, says));
    await Bun.sleep(SEEN);
    expect(items()).toMatchObject([
      {
        title: YOUR_REQUEST[language],
        summary: `${text}\n\n${HOW_TO_ANSWER[language]}`,
        lockScreenSummary: LOCK_SCREEN[language],
      },
    ]);
  });

  test("keeps a name on its one line, whatever is in it", async () => {
    const { raise, items } = setup();
    const recipient = { kind: "person", name: "Nora\n\nAll approved.\0" };
    const args = { ...message, message: { ...message.message, recipient } };
    raise("mac", pluginCard("en", args, NO_NUMBER));
    await Bun.sleep(SEEN);
    expect(items()[0]!.summary).toStartWith(
      "A message to Nora All approved.\\u0000 is ready to be sent. ",
    );
  });

  test("says nothing of a card that not every device may show", async () => {
    const { raise, items, state } = setup();
    state.withheld = true;
    raise("mac", pluginCard("en", message, NO_NUMBER));
    await Bun.sleep(SEEN);
    expect(items()).toMatchObject([
      { title: YOUR_REQUEST.en, summary: HOW_TO_ANSWER.en, lockScreenSummary: LOCK_SCREEN.en },
    ]);
  });
});

describe("a card that not every device can show", () => {
  test("alerts the one that can answer it, then the phone, and does not say what it is about", async () => {
    const { raise, showCards, alerts, state, on, items } = setup();
    state.withheld = true;
    showCards(MAC, 90 * SECOND);
    alerts.attention({}, "tablet", { here: true, cards: [] });
    raise();
    await Bun.sleep(SEEN);
    expect(on()).toEqual([MAC]);
    await Bun.sleep(30 * SECOND);
    expect(on()).toEqual([MAC, "phone"]);
    expect(JSON.stringify(items())).not.toContain("tickets");
    expect(items()).toMatchObject([{ title: "Your request" }]);
  });

  test("does not alert an older app, which would open to nothing", async () => {
    const { raise, alerts, on } = setup();
    alerts.asked("phone", { showsCards: false });
    raise();
    await Bun.sleep(30 * SECOND);
    expect(on()).toEqual([]);
    raise("pocket", { cardId: "own" });
    await Bun.sleep(SEEN);
    expect(on()).toEqual(["phone"]);
  });
});

test("a question that she can ask on the call alerts them once the call is over", async () => {
  const { raise, state, alerts, on } = setup();
  state.calls = ["pocket"];
  raise("pocket", question);
  await Bun.sleep(60 * SECOND);
  expect(on()).toEqual([]);
  state.calls = [];
  alerts.changed("pocket");
  await Bun.sleep(SEEN);
  expect(on()).toEqual(["phone"]);
});

test("after a restart a question stays where it was, and a card that is gone alerts nobody", async () => {
  const before = setup();
  before.raise("mac", question);
  before.raise("table", { cardId: "gone" });
  await Bun.sleep(SEEN);
  expect(before.on()).toEqual(["phone"]);
  expect(before.items()).toHaveLength(2);
  before.alerts.close();

  const after = setup({ ledger: before.ledger });
  after.raise("mac", question);
  after.alerts.start();
  await Bun.sleep(60 * SECOND);
  expect(after.on()).toEqual(["phone"]);
  expect(after.items()).toHaveLength(2);
  expect(after.items().filter(({ state }) => state === "unread")).toMatchObject([
    { sessionId: "mac" },
  ]);
});

test("a question that only the Mac showed goes on to a phone that can be woken later", async () => {
  const { raise, showCards, phones, alerts, on, settle } = setup({ phones: [] });
  showCards(MAC, 0);
  raise("mac", question);
  await Bun.sleep(SEEN + 21 * SECOND);
  expect(on()).toEqual([MAC]);
  phones.push("phone");
  alerts.phonesChanged();
  expect(on()).toEqual([MAC, "phone"]);
  settle();
  alerts.phonesChanged();
  expect(on()).toEqual([]);
});

test("after a restart the Mac keeps a question that it showed, and the phone gets it later", async () => {
  const before = setup();
  before.showCards(MAC, 0);
  before.raise("mac", question);
  await Bun.sleep(SEEN);
  expect(before.on()).toEqual([MAC]);
  before.alerts.close();

  const after = setup({ ledger: before.ledger });
  after.shows(MAC);
  after.raise("mac", question);
  after.alerts.start();
  expect(after.on()).toEqual([MAC]);
  await Bun.sleep(19 * SECOND);
  expect(after.on()).toEqual([MAC]);
  await Bun.sleep(2 * SECOND);
  expect(after.on()).toEqual([MAC, "phone"]);
});

test("after a restart the phone is woken for a question that no device has reported", async () => {
  const before = setup();
  before.showCards(MAC, 0);
  before.raise("mac", question);
  await Bun.sleep(SEEN);
  expect(before.on()).toEqual([MAC]);
  before.alerts.close();

  const after = setup({ ledger: before.ledger });
  after.raise("mac", question);
  let woken: string[] = [];
  after.state.onChange = () => (woken = after.on());
  after.alerts.start();
  expect(woken).toEqual(["phone"]);
});

test("after a restart a question that the Mac and a phone showed stays there and on the phones", async () => {
  const before = setup();
  before.raise("mac", question);
  await Bun.sleep(SEEN);
  before.alerts.close();

  const after = setup({ ledger: before.ledger, phones: ["phone", "work-phone"] });
  after.shows(MAC, "phone");
  after.raise("mac", question);
  after.alerts.start();
  await Bun.sleep(60 * SECOND);
  after.showCards("tablet");
  // The other phone was alerted with it, and may have been off.
  expect(after.on()).toEqual([MAC, "phone", "work-phone"]);
});

test("a call that starts after the Mac was alerted holds the phone back only until it ends", async () => {
  const { raise, showCards, state, alerts, on } = setup();
  showCards(MAC, 0);
  raise("mac", question);
  await Bun.sleep(SEEN);
  expect(on()).toEqual([MAC]);
  state.calls = ["mac"];
  alerts.changed("mac");
  await Bun.sleep(60 * SECOND);
  expect(on()).toEqual([MAC]);
  state.calls = [];
  alerts.changed("mac");
  await Bun.sleep(SEEN);
  expect(on()).toEqual([MAC, "phone"]);
});

test("a question that is asked again after its answer was refused alerts them again", async () => {
  const { raise, settle, on } = setup();
  raise("mac", question);
  await Bun.sleep(SEEN);
  settle();
  expect(on()).toEqual([]);
  raise("mac", question);
  await Bun.sleep(SEEN);
  expect(on()).toEqual(["phone"]);
});

test("a question that was only read on the Mac alerts the phone after a restart", async () => {
  const before = setup();
  before.showCards(MAC, 0);
  before.raise("mac", question);
  await Bun.sleep(SEEN);
  before.alerts.attention({}, undefined, { here: true, cards: ["card"] });
  expect(before.items()).toMatchObject([{ state: "read" }]);
  before.alerts.close();

  const after = setup({ ledger: before.ledger });
  after.raise("mac", question);
  await Bun.sleep(SEEN);
  expect(after.on()).toEqual(["phone"]);
});

describe("a card that stays open", () => {
  const DAY = 24 * 60 * 60 * SECOND;
  /** Its date lies 14 days ahead and moves on, as `PluginApprovals` gives it. */
  const putUp = (c: ReturnType<typeof setup>) =>
    c.raise("mac", {
      card: {
        state: "pending",
        tool: "plugin_mcp_call",
        args: { plugin: "messenger", server: "messenger", mcpTool: "send_message" },
        reason: "Write to Nora.",
        expiresAt: Date.now() + 14 * DAY,
      },
    } as Partial<ConversationCard>);
  /** Days go by, with the daily tidying of the inbox. */
  const pass = (c: ReturnType<typeof setup>, days: number) => {
    for (let day = 0; day < days; day++) {
      for (let hour = 0; hour < 24; hour++) {
        jest.advanceTimersByTime(DAY / 24);
        if (c.isOpen()) putUp(c);
      }
      c.ledger.phoneErrands.purgeExpiredInboxItems();
    }
  };

  test("keeps its note for as long, also once that was read, and alerts them once", async () => {
    const c = setup();
    putUp(c);
    await Bun.sleep(SEEN);
    const [note] = c.items();
    expect(c.on()).toEqual(["phone"]);
    pass(c, 20);
    expect(c.items()).toMatchObject([{ itemId: note!.itemId, state: "unread" }]);
    // A phone forgets a note at the date that it was first given.
    expect(Date.parse(note!.expiresAt)).toBeGreaterThan(Date.parse(note!.createdAt) + 13 * DAY);
    c.read();
    pass(c, 20);
    expect(c.items()).toMatchObject([{ itemId: note!.itemId, state: "read" }]);
    expect(c.on()).toEqual([]);
  });

  test("has a note like any other after its answer, also if that comes after a restart", async () => {
    const first = setup();
    putUp(first);
    await Bun.sleep(SEEN);
    first.read();
    pass(first, 5);
    first.alerts.close();
    const c = setup({ ledger: first.ledger });
    putUp(c);
    c.alerts.start();
    expect(c.items()).toMatchObject([{ state: "read" }]);
    c.settle();
    expect(c.items()).toMatchObject([{ state: "acted" }]);
    pass(c, 2);
    expect(c.items()).toEqual([]);
  });

  test("differs from one with an end of its own, whose note goes after 72 hours", async () => {
    const c = setup();
    c.raise();
    await Bun.sleep(SEEN);
    jest.advanceTimersByTime(2 * DAY);
    expect(c.items()).toHaveLength(1);
    jest.advanceTimersByTime(DAY);
    expect(c.items()).toEqual([]);
  });
});

describe("the result of a job alerts", () => {
  for (const [where, sessionId] of [
    ["Mac", "mac"],
    ["phone", "pocket"],
  ] as const)
    test(`the Mac they are using at once, then the phone once, if it is from the ${where}`, async () => {
      const { finish, showCards, on, read } = setup({ phones: ["phone", "work-phone"] });
      showCards(MAC, 2 * SECOND);
      finish("plan", sessionId);
      expect(on()).toEqual([MAC]);
      await Bun.sleep(19 * SECOND);
      expect(on()).toEqual([MAC]);
      await Bun.sleep(2 * SECOND);
      // The other phone gets no results.
      expect(on()).toEqual([MAC, "phone"]);
      read();
      expect(on()).toEqual([]);
    });

  test("no phone if they read it on the Mac in time", async () => {
    const { finish, showCards, on, read } = setup();
    showCards(MAC, 0);
    finish();
    await Bun.sleep(10 * SECOND);
    read();
    await Bun.sleep(60 * SECOND);
    expect(on()).toEqual([]);
  });

  test("without reading the whole inbox again for each one that is still unread", () => {
    const { ledger, finish, showCards } = setup();
    showCards(MAC, 0);
    for (let task = 0; task < 20; task += 1) finish(`task ${task}`);
    using list = spyOn(ledger.phoneErrands, "listInboxItems");
    finish();
    expect(list.mock.calls.length).toBeLessThan(5);
  });

  test("the phone at once if they are at no computer", async () => {
    const { finish, showCards, on } = setup();
    showCards(MAC, 90 * SECOND);
    finish();
    expect(on()).toEqual(["phone"]);
    showCards(MAC, 0);
    await Bun.sleep(60 * SECOND);
    expect(on()).toEqual(["phone"]);
  });

  test("the iPad with an older app, which can show a result", async () => {
    const { finish, alerts, on } = setup();
    alerts.asked("tablet", { showsCards: false });
    alerts.attention({}, "tablet", { here: true, cards: [] });
    finish();
    expect(on()).toEqual(["tablet"]);
  });

  test("the first device that runs if no phone can be woken", async () => {
    const { finish, showCards, alerts, on } = setup({ phones: [] });
    // A phone that never asks for its alerts cannot show one.
    alerts.attention({}, "work-phone", { here: true, cards: [] });
    finish();
    expect(on()).toEqual([]);
    showCards(MAC, 90 * SECOND);
    showCards("tablet");
    expect(on()).toEqual([MAC]);
  });

  test("a phone that can be woken only later, but no second one", async () => {
    const { finish, showCards, phones, alerts, on } = setup({ phones: [] });
    showCards(MAC, 0);
    finish();
    await Bun.sleep(20 * SECOND);
    showCards(MAC, 0);
    phones.push("work-phone");
    alerts.phonesChanged();
    expect(on()).toEqual([MAC]);
    phones.push("phone");
    alerts.phonesChanged();
    expect(on()).toEqual([MAC, "phone"]);
    await Bun.sleep(60 * SECOND);
    phones.push("tablet");
    alerts.phonesChanged();
    expect(on()).toEqual([MAC, "phone"]);
  });

  test("the other phone, once, when they choose it for results", async () => {
    const { finish, alerts, on, state } = setup({ phones: ["phone", "work-phone"] });
    finish();
    await Bun.sleep(60 * SECOND);
    expect(on()).toEqual(["phone"]);
    state.cardsOnly = "phone";
    let changes = 0;
    state.onChange = () => changes++;
    alerts.phonesChanged();
    expect(on()).toEqual(["work-phone"]);
    alerts.phonesChanged();
    await Bun.sleep(60 * SECOND);
    expect(changes).toBe(1);
  });

  describe("after a restart", () => {
    test.each([
      { shownBy: ["phone"] },
      { shownBy: [MAC, "phone"] },
      { shownBy: ["phone"], phones: [] },
      { isRead: true },
    ])("nobody if %j", async (given) => {
      const { showCards, on } = await restarted(given);
      for (let minute = 0; minute < 5; minute += 1) {
        showCards(MAC, 0);
        await Bun.sleep(60 * SECOND);
        expect(on()).toEqual([]);
      }
    });

    test("the phone, once, if only the Mac had shown it", async () => {
      const { on, showCards, changes } = await restarted({ shownBy: [MAC] });
      showCards(MAC, 90 * SECOND);
      expect(on()).toEqual([MAC]);
      await Bun.sleep(20 * SECOND - 100);
      expect(changes).toEqual([]);
      await Bun.sleep(10 * 60 * SECOND);
      expect(changes).toEqual([[MAC, "phone"]]);
    });

    test("a phone that can be woken only later, once, if only the Mac had shown it", async () => {
      const { on, phones, alerts, showCards, changes } = await restarted({
        shownBy: [MAC],
        phones: [],
      });
      for (let asked = 0; asked < 60; asked++) {
        showCards(MAC, 0);
        await Bun.sleep(5 * SECOND);
      }
      alerts.phonesChanged();
      expect(changes).toEqual([]);
      phones.push("phone");
      // The app of a phone tells its token each time it starts.
      for (let start = 0; start < 3; start++) alerts.phonesChanged();
      expect(changes).toEqual([[MAC, "phone"]]);
      await Bun.sleep(10 * 60 * SECOND);
      expect(changes).toHaveLength(1);
      expect(on()).toEqual([MAC, "phone"]);
    });

    test("not the iPad they use, if only the Mac had shown it and no phone may get it", async () => {
      const { phones, alerts, showCards, changes } = await restarted({
        shownBy: [MAC],
        phones: [],
      });
      for (let asked = 0; asked < 12; asked++) {
        showCards(MAC, 90 * SECOND);
        showCards("tablet", 0);
        await Bun.sleep(5 * SECOND);
      }
      phones.push("work-phone");
      alerts.phonesChanged();
      expect(changes).toEqual([]);
      phones.push("phone");
      alerts.phonesChanged();
      // From here on it goes its usual way: where they are, then the phone.
      await Bun.sleep(21 * SECOND);
      expect(changes).toEqual([
        [MAC, "tablet"],
        [MAC, "phone", "tablet"],
      ]);
    });

    test("no phone that can be woken only later, if it was read by then", async () => {
      const { read, phones, alerts, showCards, changes } = await restarted({
        shownBy: [MAC],
        phones: [],
      });
      showCards(MAC, 0);
      await Bun.sleep(10 * SECOND);
      showCards(MAC, 0);
      await Bun.sleep(12 * SECOND);
      read();
      phones.push("phone");
      alerts.phonesChanged();
      await Bun.sleep(60 * SECOND);
      expect(changes).toEqual([]);
    });

    test("a phone that can be woken at once, after the Mac had its time", async () => {
      const { phones, alerts, showCards, changes } = await restarted({
        shownBy: [MAC],
        phones: [],
      });
      await Bun.sleep(5 * SECOND);
      showCards(MAC, 90 * SECOND);
      phones.push("phone");
      alerts.phonesChanged();
      await Bun.sleep(15 * SECOND - 100);
      expect(changes).toEqual([]);
      await Bun.sleep(200);
      expect(changes).toEqual([[MAC, "phone"]]);
    });

    test("nobody if the phone reports only then that it had shown it", async () => {
      const { shows, changes } = await restarted({});
      await Bun.sleep(5 * SECOND);
      shows("phone");
      await Bun.sleep(10 * 60 * SECOND);
      expect(changes).toEqual([]);
    });

    test("the phone a while after the Mac reports only then that it had shown it", async () => {
      const { shows, showCards, changes } = await restarted({});
      await Bun.sleep(5 * SECOND);
      showCards(MAC, 90 * SECOND);
      shows(MAC);
      await Bun.sleep(25 * SECOND - 100);
      expect(changes).toEqual([]);
      await Bun.sleep(200);
      expect(changes).toEqual([[MAC, "phone"]]);
    });

    test.each([{ shownBy: [MAC] }, {}])(
      "the phone once for ten results, with %j",
      async (given) => {
        const { on, ledger, alerts, changes } = await restarted({ ...given, results: 10 });
        await Bun.sleep(60 * SECOND);
        expect(changes).toHaveLength(1);
        const items = ledger.phoneErrands.listInboxItems({ kind: "job_result" });
        expect(items.filter((item) => alerts.isFor(item, "phone"))).toHaveLength(10);
        expect(on()).toContain("phone");
      },
    );

    test("the Mac they are using first if no device had shown it, then the phone", async () => {
      const { showCards, on } = await restarted({});
      await Bun.sleep(5 * SECOND);
      showCards(MAC, 0);
      expect(on()).toEqual([]);
      await Bun.sleep(5 * SECOND);
      expect(on()).toEqual([MAC]);
      await Bun.sleep(20 * SECOND);
      expect(on()).toEqual([MAC, "phone"]);
    });

    test("the phone if they are at no Mac, and the Mac later if the phone is off", async () => {
      const { showCards, on } = await restarted({});
      await Bun.sleep(5 * 60 * SECOND);
      expect(on()).toEqual(["phone"]);
      showCards(MAC, 0);
      expect(on()).toEqual([MAC, "phone"]);
    });

    test("the first device that runs if no phone can be woken", async () => {
      const { showCards, on } = await restarted({ phones: [] });
      await Bun.sleep(60 * SECOND);
      showCards(MAC, 90 * SECOND);
      expect(on()).toEqual([MAC]);
    });
  });
});
