import { beforeEach, describe, expect, test } from "bun:test";
import {
  assistantMessageSequence,
  cardItemKey,
  inboxEntries,
  inboxRef,
  inboxRowOf,
  isUnreadEntry,
  PhoneInboxItemSchema,
  type PhoneInboxItem,
  PHONE_INBOX_SUMMARY_MAX,
} from "@overseer/protocol";
import { InboxRows } from "./inbox-rows.ts";
import { JOB_TEXT_MAX, saveJobItem, saveJobPages } from "./job-items.ts";
import type { Ledger } from "./ledger.ts";
import { linkWork } from "./main-conversation.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { PhoneInboxDelivery } from "./phone-inbox-delivery.ts";
import type { Work } from "./request-work.ts";
import { noteGone, noteMade, noteReceipt, noteWork } from "./requests.ts";
import { clock, on, onCleanup, SESSION, useRequests, world } from "./requests-fixture.ts";
import { closeCodingQuestions, saveCodingEnd, saveCodingQuestion } from "./worker-jobs.ts";

useRequests();
beforeEach(() => void clock(0));

const NOW = "**As it is now**";

const SET = "Your reminder “Water the basil” is set for Saturday, 3 January 2099 at 18:00 (UTC).";
const NOON = "**Monday, 3 May 2027 at 14:00**";
/** What a draft to Alex says. */
const written = (text: string, more: object = {}) =>
  ({
    kind: "message",
    app: "WhatsApp",
    service: "WhatsApp",
    sender: null,
    recipient: { name: "Alex", number: null },
    text,
    attachments: [],
    hiddenCharacters: false,
    ...more,
  }) as never;
const numbered = (number: string | null) => ({ recipient: { name: "Alex", number } });
const at = (minutes: number) =>
  new Date(Date.parse("2027-05-03T12:00:00.000Z") + minutes * 60_000).toISOString();
const cardKey = (id: string) => cardItemKey({ taskId: "", cardId: id }).slice("job::".length);

function inbox(appName?: (plugin: string) => string | undefined) {
  const made = world();
  const { ledger } = made;
  const { phoneErrands } = ledger;
  const rows = new InboxRows({ ledger, timeZone: () => "Europe/Madrid", appName });

  type Saved = Partial<Parameters<typeof saveJobItem>[1]>;
  /** What came of a task, as its answer in the conversation or as what a helper of it found. */
  const save = ({ id }: Work, part: string, text: string, more: Saved = {}) =>
    saveJobItem(ledger, {
      sessionId: SESSION,
      dedupeKey: `job:${id}:${part}`,
      title: "Look at the charger",
      status: "finished",
      text,
      ...more,
    });
  const settle = (item: PhoneInboxItem, state: "read" | "acted" = "read") =>
    phoneErrands.markInboxItemReviewed(item.itemId, state)!;
  const items = () => phoneErrands.getInboxSnapshot().items;
  const all = (mayShow = true) => rows.of(items(), () => mayShow);
  const delivery = (isFor = () => true) => {
    const alerting = new PhoneInboxDelivery({
      database: ledger.database,
      store: phoneErrands,
      recipients: () => [{ deviceId: "phone", token: null }],
      rowsFor: () => all().map(({ row }) => row),
      isFor,
    });
    onCleanup(() => alerting.close());
    return alerting;
  };
  return {
    ...made,
    rows,
    save,
    settle,
    items,
    all,
    shown: (mayShow?: boolean) => all(mayShow).map(({ row }) => row),
    /** What the app shows as one entry each: what stands on top of it, and what below that. */
    entries: () =>
      inboxEntries(all().map(({ row }) => row)).map(({ item, below }) =>
        below ? [item.summary, below.summary] : [item.summary],
      ),
    delivery,
    /** What each device is alerted to, and with which item. */
    alerts() {
      const { current, items: alerting } = delivery().pending("phone");
      expect(current).toHaveLength(alerting.length);
      return alerting;
    },
  };
}

/** An item that stands alone, as the inbox shows it: its link says that there is nothing else. */
const alone = (item: PhoneInboxItem) => ({ ...item, deepLink: `${item.deepLink}?also=` });

/** What a device alerts to as it asks, which it then reports. */
const alertsOf = (delivery: PhoneInboxDelivery) => (deviceId: string) => {
  const ids = delivery.fetch(deviceId).items.map(({ itemId }) => itemId);
  const keys = ids.map((id) => `item:${id}`);
  delivery.acknowledge(deviceId, keys);
  return ids;
};

/** With a request whose coding job can fail. */
const failing = () => {
  const made = inbox();
  const task = made.ask();
  made.code("codes", task);
  const job = made.database
    .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
    .get()!;
  const fail = () => {
    saveCodingEnd(made.ledger, job, { status: "failed", latest: "The build broke." });
    return made.items().find(({ dedupeKey }) => dedupeKey.startsWith("coding:"))!;
  };
  const upgrade = (item: PhoneInboxItem) =>
    made.ledger.phoneErrands.upsertInboxItem({ ...item, priority: "high" });
  return { ...made, task, fail, upgrade };
};

/** With a request that has two results and a card that is over, as a device shows them. */
const opened = () => {
  const made = inbox();
  const { ask, save, settle, all, items } = made;
  const task = ask();
  const question = { status: "needs_decision" } as const;
  const card = settle(save(task, "card:1", "May I?", question), "acted");
  const first = save(task, "17", "The charger is in the red bag.");
  clock(20);
  const second = save(task, "workers", "It is in the shed after all.", { priority: "normal" });
  const [{ row }] = all() as [ReturnType<typeof all>[number]];
  expect(inboxRef(row)).toStartWith(`${row.itemId}?also=`);
  const stateOf = ({ itemId }: PhoneInboxItem) =>
    items().find((item) => item.itemId === itemId)?.state;
  return { ...made, task, ref: inboxRef(row), first, second, card, stateOf };
};

describe("the inbox", () => {
  test("shows all that came of one request in one row, with the newest on top", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    save(task, "17", "The charger is in the red bag.");
    clock(20);
    save(task, "workers", "It is in the shed after all.", { title: "And look in the shed" });
    const [row, ...others] = shown();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      title: "Look at the charger",
      createdAt: "2027-05-03T12:20:00.000Z",
      state: "unread",
      summary: [
        "It is in the shed after all.",
        "**Monday, 3 May 2027 at 14:00**",
        "The charger is in the red bag.",
      ].join("\n\n"),
    });
  });

  test("keeps the results of two requests apart", () => {
    const { ask, save, shown, items } = inbox();
    save(ask(), "17", "The charger is in the red bag.");
    save(ask(), "18", "The train leaves at 9:40.");
    expect(shown()).toEqual(items().map(alone));
  });

  test("shows something that is said twice only once", () => {
    const { ask, save, all } = inbox();
    const task = ask();
    save(task, "workers", "The charger is in the red bag.\n\nI looked in the shed as well.");
    clock(1);
    save(task, "17", "I looked in the shed as well.\n\nThe charger is in the red bag.\n\nShall I?");
    const [{ row, items }] = all() as [ReturnType<typeof all>[number]];
    expect(row.summary).toBe(
      "I looked in the shed as well.\n\nThe charger is in the red bag.\n\nShall I?",
    );
    expect(items).toHaveLength(2);
  });

  test("goes by when things happened, and not by what is loud, read or saved late", () => {
    const { ask, save, settle, shown, alerts } = inbox();
    const task = ask();
    const loud = save(task, "17", "The charger is in the red bag.");
    clock(20);
    const quiet = save(task, "workers", "It is in the shed after all.", { priority: "normal" });
    clock(25);
    const happenedAt = "2027-05-03T11:50:00.000Z";
    save(task, "16", "I am looking for it.", { happenedAt, priority: "normal" });
    const texts = [
      "It is in the shed after all.",
      `${NOON}\n\nThe charger is in the red bag.`,
      "**Monday, 3 May 2027 at 13:50**\n\nI am looking for it.",
    ];
    expect(shown()).toMatchObject([{ summary: texts.join("\n\n"), state: "unread" }]);
    // The quiet one alerts nobody, and does not take the alert of the other one away.
    expect(shown()[0]).toMatchObject({ itemId: loud.itemId, priority: "high" });
    expect(alerts()).toMatchObject([{ itemId: loud.itemId }]);

    settle(loud);
    expect(shown()).toMatchObject([
      { itemId: quiet.itemId, state: "unread", priority: "normal", summary: texts.join("\n\n") },
    ]);
    expect(shown()[0]).not.toHaveProperty("reviewedAt");
    expect(alerts()).toEqual([]);
  });

  test("never has on top what was found out of date, unless it is all that there is", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    save(task, "17", "Tuesday is free.");
    clock(5);
    settle(save(task, "workers:aside", "Wednesday is free.", { priority: "normal" }));
    expect(shown()).toMatchObject([
      {
        summary: "Tuesday is free.\n\n**Monday, 3 May 2027 at 14:05**\n\nWednesday is free.",
        state: "unread",
      },
    ]);
    const other = ask();
    for (const [minute, text] of ["The water is on.", "The water is off."].entries()) {
      clock(6 + minute);
      settle(save(other, `${minute}:aside`, text, { priority: "normal" }));
    }
    expect(shown().map(({ summary }) => summary)).toContain(
      "The water is off.\n\n**Monday, 3 May 2027 at 14:06**\n\nThe water is on.",
    );
  });

  test("keeps on top what she still asks them in words, until the request goes on", () => {
    const { ask, save, database, requests, shown } = inbox();
    const task = ask();
    save(task, "17", "Which hotel?", { status: "needs_decision" });
    clock(5);
    save(task, "workers", "The Alba has a pool.");
    expect(shown()).toMatchObject([
      { summary: expect.stringMatching(/^Which hotel\?/), job: { status: "needs_decision" } },
    ]);
    clock(9);
    noteReceipt(database, requests.of(task)[0]!.id, "change", { to: task, turn: "said" });
    expect(shown()).toMatchObject([
      { summary: expect.stringMatching(/^The Alba has a pool\./), job: { status: "finished" } },
    ]);
  });

  describe("of a request whose coding job failed", () => {
    const BROKE = expect.stringMatching(/^The coding job failed\.\n\nThe build broke\./);

    test("says so, though the text before it was louder", () => {
      const { task, fail, finish, save, shown } = failing();
      finish(task, "I started it");
      save(task, "17", "I started a coding job on it.");
      clock(10);
      fail();
      expect(shown()).toMatchObject([
        { summary: BROKE, job: { status: "failed" }, state: "unread", priority: "high" },
      ]);
    });

    test("says so, though the text from before it was saved after it", () => {
      const { task, fail, upgrade, finish, save, shown, alerts } = failing();
      finish(task, "I started it");
      const happenedAt = new Date().toISOString();
      clock(1);
      upgrade(fail());
      clock(2);
      const late = save(task, "17", "I started a coding job on it.", { happenedAt });
      expect(shown()).toMatchObject([{ summary: BROKE, job: { status: "failed" } }]);
      // Whatever is new alerts them, and the alert says how the request stands.
      expect(alerts()).toMatchObject([{ itemId: late.itemId, job: "failed" }]);
    });

    test("says so, though the answer was written after it by somebody who had not heard", () => {
      const { task, fail, upgrade, finish, save, shown, alerts } = failing();
      clock(1);
      upgrade(fail());
      clock(2);
      finish(task, "I started it");
      const answer = save(task, "17", "I started a coding job on it.");
      expect(shown()).toMatchObject([
        {
          summary: BROKE,
          job: { status: "failed" },
          lockScreenSummary: "A job could not be finished.",
        },
      ]);
      expect(alerts()).toMatchObject([{ itemId: answer.itemId, job: "failed" }]);
    });

    test("does not call an answer finished, though the failure itself is gone", () => {
      const { task, fail, finish, save, shown, ledger } = failing();
      finish(task, "I started it");
      save(task, "17", "I started a coding job on it.");
      clock(1);
      ledger.phoneErrands.removeInboxItem(fail().itemId);
      expect(shown()).toMatchObject([
        {
          summary: "I started a coding job on it.",
          job: { status: "failed" },
          lockScreenSummary: "A job could not be finished.",
        },
      ]);
      // How it went on may not be for everybody who sees the answer.
      expect(shown(false)).toMatchObject([{ job: { status: "finished" } }]);
    });
  });

  test("shows a reminder as it is now, and not as it was when she told of it", () => {
    const { ask, save, remind, ledger, shown } = inbox();
    const task = ask();
    const reminder = remind(task);
    save(task, "17", "I will remind you on Saturday at seven.");
    expect(shown()[0]!.summary).toBe(
      [NOW, SET, "**Monday, 3 May 2027 at 14:00**", "I will remind you on Saturday at seven."].join(
        "\n\n",
      ),
    );

    ledger.reminders.update(
      reminder.id,
      { revision: 1, dueAt: Date.parse("2099-01-03T17:30:00Z") },
      Date.now(),
    );
    expect(shown()[0]!.summary).toContain("at 17:30 (UTC).");
    expect(shown()[0]!.summary).not.toContain("18:00");

    ledger.reminders.update(reminder.id, { revision: 2, enabled: false }, Date.now());
    expect(shown()[0]!.summary).toContain("Your reminder “Water the basil” is paused.");
  });

  test("says that in the language of the conversation", () => {
    const { ledger, ask, save, remind, shown } = inbox();
    startSession(ledger, "in-spanish", { persona: "marta" });
    const task = ask({ sessionId: "in-spanish" });
    remind(task);
    save(task, "17", "Te aviso el sábado.", { sessionId: "in-spanish" });
    expect(shown()[0]!.summary).toBe(
      [
        "**Así está ahora**",
        "Tu recordatorio «Water the basil» está puesto para el sábado, 3 de enero de 2099, 18:00 (UTC).",
        "**lunes, 3 de mayo de 2027, 14:00**",
        "Te aviso el sábado.",
      ].join("\n\n"),
    );
  });

  test("does not repeat what the answer says already", () => {
    const { ask, save, remind, shown } = inbox();
    const task = ask();
    remind(task);
    const text = `Done.\n\n${SET}`;
    save(task, "17", text);
    expect(shown()[0]!.summary).toBe(text);
  });

  test("tells what a request has left only to whoever may see all of it", () => {
    const { ask, save, remind, shown, items } = inbox();
    const task = ask();
    remind(task);
    save(task, "17", "Done.");
    expect(shown(false)).toEqual(items().map(alone));
  });

  test("tells what became of something that is not there any more", () => {
    const { ask, save, remind, ledger, database, shown } = inbox();
    const task = ask();
    const [reminder, dropped] = [remind(task), remind(task, "voice")];
    const change = { action: "add", text: "Use metric." } as const;
    const { id, revision } = ledger.standingInstructions.change(change, "owner").instructions[0]!;
    noteMade(database, task, { kind: "rule", id });
    const draft = { kind: "draft", plugin: "work-mail", id: "1" } as const;
    const message = written("See you at nine.\nBring the charger.");
    noteMade(database, task, { ...draft, message });
    save(task, "17", "Done.");
    const now = () => {
      const [head, ...parts] = shown()[0]!.summary.split("\n\n");
      expect([head, ...parts.slice(-2)]).toEqual([NOW, "**Monday, 3 May 2027 at 14:00**", "Done."]);
      return parts.slice(0, -2);
    };
    expect(now().slice(2)).toEqual([
      "Your standing instructions now say: “Use metric.”",
      "A draft to Alex was saved in work mail and left unsent.",
      "> See you at nine.\n> Bring the charger.",
    ]);

    ledger.reminders.cancel(dropped.id, Date.now());
    const due = Date.parse("2099-01-03T18:00:00Z");
    expect(ledger.reminders.fireDue(due, due - 1)).toHaveLength(1);
    ledger.standingInstructions.change({ action: "delete", id, revision }, "owner");
    noteGone(database, draft);
    expect(now()).toEqual([
      "Your reminder “Water the basil” went off on Saturday, 3 January 2099 at 19:00.",
      "Your reminder “Water the basil” is no longer set.",
      "A standing instruction that came of this no longer applies.",
      "The draft to Alex in work mail is no longer there.",
      "> See you at nine.\n> Bring the charger.",
    ]);
    expect(reminder.id).not.toBe(dropped.id);
  });

  describe("says how a draft is only once", () => {
    const LEFT = "A draft to Alex was saved in WhatsApp and left unsent.";
    const LEFT_NOW = [NOW, "A draft to Alex was saved in Work chat and left unsent.", "> See you."];
    const draft = { kind: "draft", plugin: "chat", id: "1" } as const;
    /** With a draft, and an answer that says by itself that it left one, as those of helpers do. */
    const left = (answer: string, message = written("See you.")) => {
      const made = inbox(() => "Work chat");
      const task = made.ask();
      noteMade(made.database, task, { ...draft, message });
      made.save(task, "workers", answer);
      const parts = () => made.shown()[0]!.summary.split("\n\n");
      return { ...made, task, parts };
    };

    test("and leaves it to the answer once the draft is gone", () => {
      const { parts, items, database } = left(`${LEFT}\nThe train leaves at 9:40.`);
      expect(parts()).toEqual([...LEFT_NOW, NOON, "The train leaves at 9:40."]);
      noteGone(database, draft);
      expect(parts()).toEqual([
        NOW,
        "The draft to Alex in Work chat is no longer there.",
        "> See you.",
        NOON,
        `${LEFT}\nThe train leaves at 9:40.`,
      ]);
      expect(items()).toMatchObject([{ summary: `${LEFT}\nThe train leaves at 9:40.` }]);
    });

    test("and says that it went out once its app took it for sending", () => {
      const { parts, database } = left("Done.");
      noteGone(database, draft, true);
      expect(parts().slice(0, 2)).toEqual([NOW, "The message to Alex was accepted for sending."]);
    });

    test("and says nothing of one that gave way to another for the same person", () => {
      const to = numbered("+34600111002");
      const { parts, task, database } = left("Done.", written("See you.", to));
      noteGone(database, draft);
      const message = written("See you on Sunday.", to);
      noteMade(database, task, { ...draft, id: "2", message });
      expect(parts()).toEqual([LEFT_NOW[0]!, LEFT_NOW[1]!, "> See you on Sunday.", NOON, "Done."]);
      noteGone(database, { ...draft, id: "2" }, true);
      expect(parts()[1]).toBe("The message to Alex was accepted for sending.");
      expect(parts().join()).not.toContain("no longer there");
    });

    test.each([
      ["has another number", "+34600111002", "+34600111003"],
      ["may be somebody else", null, null],
    ])("but keeps one when who has that name %s", (_, first, second) => {
      const { parts, task, database } = left("Done.", written("See you.", numbered(first)));
      noteGone(database, draft);
      const message = written("See you on Sunday.", numbered(second));
      noteMade(database, task, { ...draft, id: "2", message });
      expect(parts()).toContain("The draft to Alex in Work chat is no longer there.");
      expect(parts()).toContain("> See you on Sunday.");
    });

    test("also below a later answer, and where an answer says nothing else", () => {
      const { parts, task, save, all } = left(LEFT);
      expect(parts()).toEqual(LEFT_NOW);
      clock(20);
      save(task, "18", "It is written.");
      expect(parts()).toEqual([...LEFT_NOW, "**Monday, 3 May 2027 at 14:20**", "It is written."]);
      expect(all()).toMatchObject([{ items: { length: 2 } }]);
    });

    test("and does not call it unsent when nobody knows that", () => {
      const { parts } = left("Done.", written("See you.", { mayAlreadyBeSent: true }));
      expect(parts()[1]).toBe(
        "A draft to Alex was saved in Work chat. Nobody knows whether it is still there. It may have been sent already.",
      );
    });
  });

  describe("says what came of the cards of a request", () => {
    const SENT = "The message to Nora was accepted for sending.";
    const DECLINED = "The message to Tom was not sent, because you declined it.";
    const EXPIRED = "The message to Tom was not sent, because you had not approved it yet.";
    const SAID = "I left it at that.";
    type Card = Parameters<Ledger["subagents"]["noteOwnerCard"]>[2];
    /** With an answer to a request whose helper put up cards that came to this. */
    const asked = (cards: readonly Partial<Card>[], answer = SAID, persona = "sky") => {
      const made = inbox((plugin) => (plugin === "home-assistant" ? "Home" : undefined));
      const { ledger, database, save } = made;
      const sessionId = "chat";
      startSession(ledger, sessionId, { persona });
      const { ask, help, turnOf, answer: file } = on(ledger, sessionId);
      const task = ask();
      const helper = help("writes", task);
      noteWork(database, helper, task);
      const run = turnOf(helper, task);
      const note = (card: Partial<Card>, index = 0) =>
        ledger.subagents.noteOwnerCard(helper.id, sessionId, {
          id: `card-${index}`,
          plugin: "messenger",
          tool: "send_message",
          sendsMessage: true,
          to: "Tom",
          at: new Date().toISOString(),
          state: "waiting",
          ...card,
        } as Card);
      cards.forEach(note);
      /** Tells the helper something, for which it leaves what it was at. */
      const tells = (interrupt = true) =>
        ledger.subagents.appendEvent(helper.id, sessionId, "input", { interrupt });
      const files = () => {
        file(run);
        ledger.subagents.updateStatus(helper.id, "completed");
      };
      save(task, "17", answer, { sessionId });
      return {
        ...made,
        task,
        note,
        tells,
        files,
        summary: (mayShow?: boolean) => made.shown(mayShow)[0]!.summary,
      };
    };
    const sent = { state: "done", to: "Nora" } as const;
    const leaves = { plugin: "home-assistant", tool: "Leave", sendsMessage: false, to: undefined };

    test.each<[string, Partial<Card>[], string[]]>([
      ["one that they declined", [{ state: "declined" }], [DECLINED]],
      ["one that ran out", [{ state: "unanswered" }], [EXPIRED]],
      ["one sent and one declined", [sent, { state: "declined" }], [SENT, DECLINED]],
      [
        "what an app was to do",
        [{ ...leaves, state: "declined" }],
        ['The "Home" action "Leave" was not carried out, because you declined it.'],
      ],
    ])("on top of what was written about it: %s", (_, cards, lines) => {
      const { files, summary, shown } = asked(cards);
      files();
      expect(summary()).toBe([NOW, ...lines, NOON, SAID].join("\n\n"));
      // They decided that, and nothing failed.
      expect(shown()).toMatchObject([{ job: { status: "finished" } }]);
      expect(summary(false)).toBe(SAID);
    });

    test("in the language of the conversation", () => {
      const { files, summary } = asked([{ state: "declined" }], SAID, "marta");
      files();
      expect(summary()).toStartWith(
        "**Así está ahora**\n\nEl mensaje para Tom no se ha enviado, porque lo rechazaste.\n\n",
      );
    });

    test("and leaves it to the answer if all of it went out, or if that says it", () => {
      const all = asked([sent]);
      all.files();
      expect(all.summary()).toBe(SAID);
      const text = `${SAID}\n${DECLINED}`;
      const one = asked([{ state: "declined" }], text);
      one.files();
      expect(one.summary()).toBe(text);
      // With the other one, all of it stands on top, and none of it twice.
      const both = asked([sent, { state: "declined" }], text);
      both.files();
      expect(both.summary()).toBe([NOW, SENT, DECLINED, NOON, SAID].join("\n\n"));
    });

    describe("and of one that was withdrawn", () => {
      const NOT_SENT = EXPIRED.replace("Tom", "Nora");
      const withdrawn = { state: "withdrawn", to: "Nora" } as const;

      test("nothing once its helper was told to change it and put up another", () => {
        const { note, tells, files, summary } = asked([withdrawn]);
        // The change is with the helper, which has not put up the other one.
        expect(summary()).toBe(SAID);
        tells();
        expect(summary()).toBe(SAID);
        // Told again before that, as they had one more thing to say.
        tells();
        note({ to: "Nora" }, 1);
        expect(summary()).toBe(SAID);
        note(sent, 1);
        files();
        expect(summary()).toBe(SAID);
      });

      test("that it was not sent if nothing says that another one is for it", () => {
        const act = { ...leaves, state: "withdrawn" } as const;
        const NOT_DONE =
          'The "Home" action "Leave" was not carried out, because you had not approved it yet.';
        for (const [first, change, next, lines] of [
          // The helper went on by itself, so the next one is one more message.
          [[withdrawn], undefined, [sent], [NOT_SENT, SENT]],
          // It was told something once it was done with that.
          [[withdrawn], false, [sent], [NOT_SENT, SENT]],
          [[{ ...withdrawn, to: "Tom" }], true, [sent], [EXPIRED, SENT]],
          // Two actions of an app can be about two things.
          [
            [act],
            true,
            [{ ...leaves, state: "done" }],
            [NOT_DONE, 'The "Home" action "Leave" was carried out.'],
          ],
          // One stands for one.
          [[withdrawn, withdrawn], true, [sent], [NOT_SENT, SENT]],
        ] as const) {
          const { note, tells, files, summary } = asked(first);
          if (change !== undefined) tells(change);
          next.forEach((card, index) => note(card, first.length + index));
          files();
          expect(summary()).toBe([NOW, ...lines, NOON, SAID].join("\n\n"));
        }
      });
    });

    test("and that nobody knows of one that was on its way as they stopped the request", () => {
      const { ledger, database, note, summary, task } = asked([{ to: "Nora" }]);
      note({ state: "approved", to: "Nora" });
      expect(summary()).toBe(SAID);
      noteReceipt(database, ledger.requests.of(task)[0]!.id, "stop", { to: task, turn: "said" });
      expect(summary()).toBe(
        [NOW, "Nobody knows whether the message to Nora was sent.", NOON, SAID].join("\n\n"),
      );
    });

    test("above a text that has no room beside it, which then says that it is cut", () => {
      const guests = Array.from({ length: 90 }, (_, index) => `Guest ${index}`);
      const { files, summary } = asked(
        guests.map((to) => ({ state: "declined", to })),
        "a word ".repeat(JOB_TEXT_MAX / 7),
      );
      files();
      const lines = guests.map((to) => DECLINED.replace("Tom", to));
      expect(summary()).toStartWith([NOW, ...lines, NOON, "a word a word"].join("\n\n"));
      expect(summary()).toEndWith("The rest is in the conversation.");
      expect(summary()).toHaveLength(PHONE_INBOX_SUMMARY_MAX);
    });

    test("and nothing of one that is not over", () => {
      const { note, files, summary } = asked([
        { state: "declined" },
        { state: "waiting", to: "Nora" },
      ]);
      const both = [NOW, DECLINED, NOON, SAID].join("\n\n");
      expect(summary()).toBe(both);
      // It was approved, and the messenger has not answered.
      note({ state: "approved", to: "Nora" }, 1);
      expect(summary()).toBe(both);
      files();
      expect(summary()).toContain("Nobody knows whether the message to Nora was sent.");
    });
  });

  test("puts a card that waits for the owner on top of its request until it is over", () => {
    const { ask, save, settle, entries, all } = inbox();
    const task = ask();
    save(task, "17", "I have written to Alex.");
    clock(5);
    const question = { status: "needs_decision" } as const;
    const card = save(task, cardKey("asked-owner:1"), "Which of the two?", question);
    expect(entries()).toEqual([["Which of the two?", `${NOON}\n\nI have written to Alex.`]]);
    // It is still there for what alerts to it or answers it.
    expect(all()[0]!.row).toEqual({ ...card, deepLink: expect.any(String) });

    settle(card, "acted");
    const [{ row, items }, ...others] = all() as [ReturnType<typeof all>[number]];
    expect(others).toEqual([]);
    expect(row.summary).toBe("I have written to Alex.");
    expect(items.map(({ itemId }) => itemId)).toContain(card.itemId);
  });

  test("does the same with a question of a coding job", () => {
    const { ask, code, ledger, database, finish, shown, entries } = inbox();
    const task = ask();
    const { id } = code("codes", task);
    finish(task, "I passed it on");
    const job = database
      .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
      .get()!;
    saveCodingEnd(ledger, job, { status: "failed", latest: "The build broke.", runId: "1" });
    clock(5);
    saveCodingQuestion(ledger, job, { requestId: "color", prompt: "Which color?" });
    expect(shown().map(({ job: status }) => status)).toEqual([
      { status: "needs_decision" },
      { status: "failed" },
    ]);
    expect(entries()).toEqual([["Which color?", expect.stringContaining("The build broke.")]]);
    closeCodingQuestions(ledger, id, "stopped");
    clock(9);
    saveCodingEnd(ledger, job, { status: "completed", latest: "It is blue now.", runId: "2" });
    const [row, ...others] = shown();
    expect(others).toEqual([]);
    expect(row!.job).toEqual({ status: "finished" });
    expect(row!.summary).toContain("It is blue now.");
    expect(row!.summary).toContain("The build broke.");
    expect(row!.summary).not.toContain("Which color?");
  });

  test("keeps one that was answered as an entry of its own, which says what the answer was", () => {
    const { ask, code, ledger, database, finish, entries } = inbox();
    const task = ask();
    const { id } = code("codes", task);
    finish(task, "I passed it on");
    const job = database
      .query<Parameters<typeof saveCodingEnd>[1], []>("SELECT * FROM coding_worker_jobs")
      .get()!;
    saveCodingEnd(ledger, job, { status: "completed", latest: "It is blue now.", runId: "1" });
    clock(5);
    saveCodingQuestion(ledger, job, { requestId: "color", prompt: "Which color?" });
    closeCodingQuestions(ledger, id, { by: "owner", answer: "Blue" });
    expect(entries().toSorted()).toEqual([
      [expect.stringContaining("It is blue now.")],
      ["Your answer: Blue\n\nWhich color?"],
    ]);
  });

  test("gives each question of a request an answer of its own", () => {
    const { ask, save, settle, entries } = inbox();
    const question = { status: "needs_decision" } as const;
    const [task, other] = [ask(), ask()];
    save(other, cardKey("3"), "Is that all?", question);
    expect(entries()).toEqual([["Is that all?"]]);

    const first = save(task, cardKey("1"), "Which of the two?", question);
    clock(1);
    const second = save(task, cardKey("2"), "May I send it?", question);
    clock(2);
    save(task, "17", "I have written to Alex.");
    const result = "**Monday, 3 May 2027 at 14:02**\n\nI have written to Alex.";
    expect(entries().toSorted()).toEqual([
      ["Is that all?"],
      ["May I send it?", result],
      ["Which of the two?"],
    ]);
    settle(second, "acted");
    expect(entries().toSorted()).toEqual([["Is that all?"], ["Which of the two?", result]]);
    settle(first, "acted");
    expect(entries().toSorted()).toEqual([["I have written to Alex."], ["Is that all?"]]);
  });

  test("counts a question as unread as long as something below it is", () => {
    const { ask, save, settle, rows, all, shown } = inbox();
    const task = ask();
    const isUnread = () => inboxEntries(shown()).map(isUnreadEntry);
    const card = save(task, cardKey("1"), "Which?", { status: "needs_decision" });
    clock(1);
    const result = save(task, "17", "I have written to Alex.");
    settle(card);
    expect(isUnread()).toEqual([true]);
    expect(rows.read(result.itemId, all())).toBeTrue();
    expect(isUnread()).toEqual([false]);
  });

  test("calls an app by the name that people know, if there is one", () => {
    const names = new Map([["google-mail", "Gmail"]]);
    const { ask, save, database, shown } = inbox((plugin) => names.get(plugin));
    const task = ask();
    noteMade(database, task, { kind: "draft", plugin: "google-mail", id: "1" });
    noteMade(database, task, { kind: "draft", plugin: "work-mail", id: "2" });
    save(task, "17", "Done.");
    const [{ summary }] = shown() as [PhoneInboxItem];
    expect(summary).toContain("A draft was saved in Gmail and left unsent.");
    expect(summary).toContain("A draft was saved in work mail and left unsent.");
  });

  test("still says how things are now beside a text that is as long as one can be", () => {
    const { ask, save, remind, database, shown } = inbox();
    const task = ask();
    remind(task);
    const text = "a word ".repeat(JOB_TEXT_MAX / 10);
    noteMade(database, task, { kind: "draft", plugin: "mail", id: "1", message: written(text) });
    save(task, "17", "x".repeat(JOB_TEXT_MAX));
    // The draft is in its app, so its line is enough where its text has no room.
    expect(shown()[0]!.summary).toBe(
      [
        NOW,
        SET,
        "A draft to Alex was saved in mail and left unsent.",
        NOON,
        "x".repeat(JOB_TEXT_MAX),
      ].join("\n\n"),
    );
  });

  test("cuts nothing off a text that is long", () => {
    const { ask, save, ledger, shown, items } = inbox();
    const task = ask();
    const long = "a word ".repeat(PHONE_INBOX_SUMMARY_MAX / 10);
    save(task, "17", `${long}first`);
    clock(1);
    save(task, "18", `${long}second`);
    clock(2);
    save(task, "19", "And that is all.");
    // Two of them have no room in one row.
    expect(shown().map(({ summary }) => summary.slice(-6))).toEqual(["second", " first"]);
    expect(shown()[0]!.summary).toStartWith("And that is all.");

    // What is too long for one item keeps its pages.
    const other = ask();
    saveJobPages(ledger, {
      sessionId: SESSION,
      dedupeKey: `job:${other.id}:workers`,
      title: "A long list",
      text: long.repeat(2),
    });
    save(other, "20", "I have a long list for you.");
    const pages = items().filter(({ title }) => title.endsWith("A long list"));
    expect(pages).toHaveLength(2);
    expect(shown()).toEqual(expect.arrayContaining(pages.map(alone)));
  });

  test("puts together nothing whose work was for more than one request", () => {
    const { ask, code, database, ledger, shown, items } = inbox();
    const task = ask();
    const job = code("codes", task);
    for (const [run, text] of ["The build broke.", "It is blue now."].entries())
      saveJobItem(ledger, {
        sessionId: SESSION,
        dedupeKey: `coding:${job.id}:${run}`,
        title: "Paint it",
        text,
      });
    expect(shown()).toHaveLength(1);
    const thread = { sessionId: SESSION, kind: "t3_thread", refId: `thread-${job.id}` } as const;
    linkWork(database, thread, [ask().id]);
    noteWork(database, job);
    expect(shown()).toEqual(items());
  });

  test("alerts with the newest result of a request only", () => {
    const { ask, save, alerts, items, rows, requests } = inbox();
    const [task, other] = [ask(), ask()];
    save(task, "17", "The charger is in the red bag.");
    save(other, "18", "The train leaves at 9:40.");
    clock(20);
    save(task, "workers", "It is in the shed after all.");
    clock(25);
    // One that alerts nobody does not take its place.
    save(task, "19", "Good luck!", { priority: "normal" });
    const ids = alerts().map(({ itemId }) => itemId);
    expect(items().flatMap(({ itemId, summary }) => (ids.includes(itemId) ? summary : []))).toEqual(
      expect.arrayContaining(["It is in the shed after all.", "The train leaves at 9:40."]),
    );
    expect(ids).toHaveLength(2);

    const idOf = (work: Work) => requests.of(work)[0]!.id;
    expect(rows.has([idOf(other)])).toBeTrue();
    expect(rows.has([idOf(ask())])).toBeFalse();
  });

  test("takes the alert for an earlier result down once there is a newer one", () => {
    const { ask, save, settle, alerts } = inbox();
    const task = ask();
    const first = save(task, "17", "The charger is in the red bag.", { priority: "critical" });
    expect(alerts()).toMatchObject([{ itemId: first.itemId, priority: "critical" }]);
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    // Whatever else is unread there is as urgent as before.
    expect(alerts()).toMatchObject([{ itemId: second.itemId, priority: "critical" }]);
    settle(first);
    expect(alerts()).toMatchObject([{ itemId: second.itemId, priority: "high" }]);
    settle(second);
    expect(alerts()).toEqual([]);
  });

  test.each(["read", "unread"] as const)(
    "alerts to a correction that is saved late, beside something newer that is %s",
    (state) => {
      const { ask, save, settle, alerts, shown } = inbox();
      const task = ask();
      clock(5);
      const newer = save(task, "workers", "It is in the shed after all.");
      if (state === "read") settle(newer);
      clock(7);
      const correction = save(task, "17", "It is not in the red bag, as I had said.", {
        priority: "critical",
        happenedAt: at(2),
      });
      expect(alerts()).toMatchObject([{ itemId: correction.itemId, priority: "critical" }]);
      // The newest still stands on top.
      expect(shown()[0]!.summary).toStartWith("It is in the shed after all.");
      settle(correction);
      expect(alerts().map(({ itemId }) => itemId)).toEqual(state === "read" ? [] : [newer.itemId]);
    },
  );

  test("alerts a device to nothing twice, and to all that it has not alerted to yet", () => {
    const { ask, save, settle, delivery } = inbox();
    const task = ask();
    const made = delivery();
    const alerted = alertsOf(made);
    const first = save(task, "17", "The charger is in the red bag.");
    expect(alerted("phone")).toEqual([first.itemId]);
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    expect(alerted("phone")).toEqual([second.itemId]);
    // It has taken the first one down by now.
    expect(alerted("phone")).toEqual([]);

    // They read the second one in the conversation, and the first one is still new to the tablet.
    settle(second);
    expect(alerted("phone")).toEqual([]);
    expect(alerted("tablet")).toEqual([first.itemId]);
    settle(first);
    for (const deviceId of ["phone", "tablet"]) {
      expect(alerted(deviceId)).toEqual([]);
      expect(made.postedBy(first)).not.toContain(deviceId);
    }
  });

  test("alerts again to a card that has been on another device meanwhile", () => {
    const { ask, save, delivery } = inbox();
    const task = ask();
    save(task, "17", "A draft to Alex is saved.", { priority: "normal" });
    const card = save(task, cardKey("send"), "Shall I send it?", { status: "needs_decision" });
    let isHere = true;
    const alerted = alertsOf(delivery(() => isHere));
    expect(alerted("phone")).toEqual([card.itemId]);
    isHere = false;
    expect(alerted("phone")).toEqual([]);
    isHere = true;
    expect(alerted("phone")).toEqual([card.itemId]);
  });

  test("alerts to another result beside one that has pages", () => {
    const { ask, save, ledger, shown, alerts } = inbox();
    const task = ask();
    const other = save(task, "17", "The charger is in the red bag.");
    clock(10);
    const [page] = saveJobPages(ledger, {
      sessionId: SESSION,
      dedupeKey: `job:${task.id}:workers`,
      title: "A long list",
      text: "a word ".repeat(PHONE_INBOX_SUMMARY_MAX / 5),
    });
    expect(shown()).toHaveLength(3);
    expect(alerts().map(({ itemId }) => itemId)).toEqual(
      expect.arrayContaining([page!.itemId, other.itemId]),
    );
  });

  describe("is read and removed by what a device showed, and not by what is there by now", () => {
    test("with all of it, also what is newer and quiet", () => {
      const { rows, all, ref, first, second, card, stateOf, shown } = opened();
      expect(rows.read(ref, all())).toBeTrue();
      expect([first, second, card].map(stateOf)).toEqual(["read", "read", "acted"]);
      expect(shown()).toMatchObject([{ state: "read" }]);
      rows.remove(ref, all());
      expect(shown()).toEqual([]);
      expect(rows.read(ref, all())).toBeFalse();
    });

    test.each(["unread", "read"] as const)("without something %s that came after it", (state) => {
      const { rows, all, ref, task, save, settle, first, second, stateOf, items } = opened();
      clock(25);
      const late = save(task, "18:aside", "Alex has it.", { happenedAt: first.createdAt });
      if (state === "read") settle(late);
      rows.read(ref, all());
      expect([first, second, late].map(stateOf)).toEqual(["read", "read", state]);
      rows.remove(ref, all());
      expect(items().map(({ itemId }) => itemId)).toEqual([late.itemId]);
    });

    test("without something quiet that came after its only item", () => {
      const { rows, all, ask, save, shown, items } = inbox();
      const task = ask();
      const only = save(task, "17", "The charger is in the red bag.");
      const ref = inboxRef(shown()[0]!);
      clock(20);
      const late = save(task, "workers", "Alex has it.", { priority: "normal" });
      // The row still goes by the one that alerts.
      expect(shown()).toMatchObject([
        { itemId: only.itemId, summary: expect.stringMatching(/^Alex/) },
      ]);
      rows.read(ref, all());
      expect(items().filter(({ state }) => state === "unread")).toEqual([late]);
      rows.remove(ref, all());
      expect(items()).toEqual([late]);
    });

    test("without what it was not shown with, for lack of room", () => {
      const { rows, all, ask, save, shown, items, ledger } = inbox();
      const task = ask();
      const short = save(task, "17", "The charger is in the red bag.");
      const [long, longer] = ["lime ", "plum "].map((word, index) => {
        clock(20 + index);
        return save(task, `${18 + index}`, word.repeat(PHONE_INBOX_SUMMARY_MAX / 10));
      }) as [PhoneInboxItem, PhoneInboxItem];
      const ref = inboxRef(shown().find(({ itemId }) => itemId === long.itemId)!);
      // Another device removes the one that took the room.
      ledger.phoneErrands.removeInboxItem(longer.itemId);
      expect(shown()).toMatchObject([{ itemId: long.itemId }]);
      rows.remove(ref, all());
      expect(items()).toMatchObject([{ itemId: short.itemId }]);
    });

    test("with what a longer result has pushed into a row of its own since", () => {
      const { rows, all, ask, save, shown, items } = inbox();
      const task = ask();
      const [long, other] = ["lime ", "plum "].map((word) =>
        word.repeat(PHONE_INBOX_SUMMARY_MAX / 10),
      ) as [string, string];
      save(task, "17", long);
      clock(20);
      save(task, "workers", "It is in the shed after all.");
      const [{ row }] = all() as [ReturnType<typeof all>[number]];
      clock(25);
      const late = save(task, "18", other);
      expect(shown()).toHaveLength(2);
      rows.remove(inboxRef(row), all());
      expect(items()).toEqual([late]);
    });

    test.each(["high", "normal"] as const)(
      "and as a whole by an older app, which only names the row, with a %s result on top",
      (priority) => {
        const { rows, all, ask, save, shown, items } = inbox();
        const task = ask();
        save(task, "17", "The charger is in the red bag.");
        clock(20);
        save(task, "workers", "It is in the shed after all.", { priority });
        const other = save(ask(), "18", "The train leaves at 9:40.");
        const rowNow = () => shown().find(({ itemId }) => itemId !== other.itemId)!;
        expect(rows.read(rowNow().itemId, all())).toBeTrue();
        expect(rowNow()).toMatchObject({ state: "read", reviewedAt: at(20) });
        rows.remove(rowNow().itemId, all());
        expect(items()).toEqual([other]);
      },
    );

    test("and by an older app without what came since, when the row goes by that", () => {
      const { rows, all, ask, save, shown, items } = inbox();
      const task = ask();
      const first = save(task, "17", "The charger is in the red bag.");
      clock(20);
      const since = save(task, "workers", "It is in the shed after all.");
      rows.read(first.itemId, all());
      expect(shown()).toMatchObject([{ itemId: since.itemId, state: "unread", priority: "high" }]);
      expect(shown()[0]).not.toHaveProperty("reviewedAt");
      rows.remove(first.itemId, all());
      expect(items()).toEqual([since]);
    });

    test("and never with something of another request whose ID begins the same", () => {
      const { rows, all, ask, save, items, ledger } = inbox();
      const [task, other] = [ask(), ask()];
      save(task, "17", "The charger is in the red bag.");
      const [held] = items();
      clock(20);
      save(task, "workers", "It is in the shed after all.");
      const [{ row }] = all() as [ReturnType<typeof all>[number]];
      const alike = ledger.phoneErrands.upsertInboxItem({
        ...held!,
        itemId: `${held!.itemId.slice(0, 8)}-another`,
        dedupeKey: `job:${other.id}:18`,
        summary: "The train leaves at 9:40.",
      });
      rows.read(inboxRef(row), all());
      expect(items().filter(({ state }) => state === "unread")).toEqual([alike]);
      rows.remove(inboxRef(row), all());
      expect(items()).toEqual([alike]);
    });

    test("also when what it was named after is gone", () => {
      const { rows, all, ref, first, second, stateOf, ledger } = opened();
      ledger.phoneErrands.removeInboxItem(first.itemId);
      expect(rows.read(ref, all())).toBeTrue();
      expect(stateOf(second)).toBe("read");
    });
  });

  test("goes as a whole, so that nothing out of date outlives what replaced it", () => {
    const { ask, save, settle, rows, all, shown, items, ledger } = inbox();
    const task = ask();
    const DAY = 24 * 60;
    settle(save(task, "workers:aside", "Wednesday is free.", { priority: "normal" }));
    clock(1);
    save(task, "17", "Tuesday is free.");
    // It stays unread for three days, and what is below it stays with it.
    expect(items().map(({ expiresAt }) => expiresAt)).toEqual([at(3 * DAY + 1), at(3 * DAY + 1)]);
    clock(60);
    rows.read(inboxRef(shown()[0]!), all());
    expect(items().map(({ expiresAt }) => expiresAt)).toEqual([at(DAY + 60), at(DAY + 60)]);
    ledger.phoneErrands.purgeExpiredInboxItems(at(DAY + 59));
    expect(items()).toHaveLength(2);
    ledger.phoneErrands.purgeExpiredInboxItems(at(DAY + 60));
    expect(items()).toEqual([]);
  });

  test("stays an item that every app can read, however much came of a request", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    const saved = Array.from({ length: 40 }, (_, count) => {
      clock(count);
      return save(task, `${count}`, `Result ${count}`);
    });
    // A row holds as many as its link can name, and the older ones stand below it by themselves.
    const [row, ...others] = shown();
    expect(PhoneInboxItemSchema.parse(row)).toEqual(row!);
    const held = saved.filter(({ itemId }) => inboxRowOf([row!], itemId));
    expect(held).toEqual(saved.slice(-held.length));
    expect(row!.summary.match(/^Result \d+$/gm)).toHaveLength(held.length);
    expect(held.length).toBeGreaterThan(20);
    expect(held.length + others.length).toBe(saved.length);
  });

  test("stays such an item, however many cards of a request are over", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    for (let card = 0; card < 40; card += 1) settle(save(task, `card:${card}`, "May I?"), "acted");
    const answer = save(task, "17", "It is sent.");
    const row = shown().find(({ itemId }) => itemId === answer.itemId)!;
    expect(PhoneInboxItemSchema.parse(row)).toEqual(row);
    expect(row.deepLink).toContain("?also=");
  });

  test("opens a message of hers in the chat, also with what came before it in the same row", () => {
    const { ask, save, items, alerts, shown, rows, all } = inbox();
    const task = ask();
    const wrote = "Kate wrote to you.";
    const says = (sequence: number, text: string) =>
      save(task, `${sequence}`, text, {
        title: wrote,
        eventSequence: sequence,
        message: { sequence },
      });
    const opens = () => shown().map((row) => assistantMessageSequence(row));
    const first = says(17, "The charger is in the red bag.");
    expect(opens()).toEqual([17]);
    const alert = { kind: "assistant_message", lockScreenSummary: wrote };
    expect(alerts()).toMatchObject([{ ...alert, itemId: first.itemId }]);

    clock(20);
    const second = says(21, "It is in the shed after all.");
    const [row] = shown() as [PhoneInboxItem];
    expect(opens()).toEqual([21]);
    expect(PhoneInboxItemSchema.parse(row)).toEqual(row);
    expect(alerts()).toMatchObject([{ ...alert, itemId: second.itemId }]);
    expect(inboxRowOf([row], first.itemId)).toBe(row);
    rows.read(inboxRef(row), all());
    expect(items().map(({ state }) => state)).toEqual(["read", "read"]);

    // What a helper found later is not in that message, so the inbox shows both.
    clock(40);
    save(task, "workers", "The shed is locked.", { priority: "normal" });
    expect(opens()).toEqual([undefined]);
  });

  test("leads to the row from the notification of a question that is over", () => {
    const { ask, save, settle, shown } = inbox();
    const task = ask();
    const card = save(task, cardKey("send"), "Shall I send it?", { status: "needs_decision" });
    const answer = save(task, "17", "It is sent.");
    expect(inboxRowOf(shown(), card.itemId)?.itemId).toBe(card.itemId);
    settle(card, "acted");
    expect(inboxRowOf(shown(), card.itemId)?.itemId).toBe(answer.itemId);
  });

  test("leads to the row from the notification of anything that it stands for", () => {
    const { ask, save, shown } = inbox();
    const task = ask();
    const first = save(task, "17", "The charger is in the red bag.");
    clock(20);
    const second = save(task, "workers", "It is in the shed after all.");
    const other = save(ask(), "18", "The train leaves at 9:40.");
    const found = ({ itemId }: PhoneInboxItem) => inboxRowOf(shown(), itemId)?.itemId;
    expect([first, second, other].map(found)).toEqual([second.itemId, second.itemId, other.itemId]);
    expect(inboxRowOf(shown(), "gone")).toBeUndefined();
  });
});
