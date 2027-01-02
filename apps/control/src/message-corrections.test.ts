/** A correction need not be dispatched to count. These run the daemon with a loopback messenger. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { createToolIntentJudge, type EarlierTurn } from "@overseer/provider-openai";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { recordSources, REPLY_NOT_SHOWN } from "./source-labels.ts";
import {
  type Call,
  CARDS,
  type Card,
  startTypedWork,
  waitsAgain,
  write,
} from "./typed-work-fixture.ts";

useBrainDaemon();

const to = "+12025550101";
const text = "Noon works.";
const request = `Tell ${to} that noon works.`;
const stop = "No, wait, don't send that!";
const mac = "mac";

/** `judged` begins with the check that starts once the worker has the job, before anything is added. */
async function preparing(from: "work" | "chat" | "call", confirm = true) {
  const judged: string[] = [];
  const check: { during?: () => Promise<void> } = {};
  const work = await startTypedWork(
    {
      judgeAskedMessage: async ({ instruction }) => {
        judged.push(instruction);
        if (check.during && judged.length === 2) {
          await check.during();
          return "aligned";
        }
        return confirm ? "confirm" : "aligned";
      },
    },
    { isOn: from !== "work" },
  );
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const release = work.holdWorkers();
  const [name, args] = write(text);
  work.follow([[name, { ...args, owner_asked: { messages: [{ to, text }] } }]]);
  const epoch = owner.socket.epoch;
  if (from === "call") {
    await openCall(work.runtime, mac, epoch);
    const eventId = "voice:rtc_mac:user:100";
    work.ledger.appendEvent(mac, epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: eventId, text: request },
    });
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: mac,
      providerSessionId: "rtc_mac",
      providerCallId: "message",
      name: "delegate_to_operator",
      instruction: "Send the message.",
    });
  } else owner.socket.send(task(mac, epoch, "request", request));
  await until(() => work.workers[0]?.task || work.requests.length > 1);
  expect(work.workers[0]?.task).toContain("Write Noon works.");
  if (from !== "call") expect(work.ledger.taskDispatchForCommand("request")?.lane).toBe(from);
  const card = () =>
    owner.socket.messages
      .filter((event) => event.type === "action.approval")
      .map(({ approval }) => approval as Card | null)
      .findLast((shown) => shown?.state === "pending");
  const finish = async () => {
    release();
    await until(() => work.notes.length || card());
    const waiting = card();
    if (waiting) owner.approve(waiting, "deny");
    return !!waiting;
  };
  return { work, owner, judged, finish, check };
}

test.each(["work", "chat", "call"] as const)(
  "a typed correction counts before sending from %s",
  async (from) => {
    const { work, owner, judged, finish } = await preparing(from);
    // What is typed during a call does not wait for the work of the call.
    if (from === "call") await owner.say("correction", stop, [], []);
    else await owner.leave("correction", stop, []);
    const asked = await finish();
    expect(work.notes).toEqual([]);
    expect(asked).toBe(true);
    expect(judged).toEqual([request, request + "\n" + stop]);
  },
);

test("an unrelated queued message is judged with the request and needs no card", async () => {
  const { work, owner, judged, finish } = await preparing("chat", false);
  const other = "What time is the last train?";
  await owner.leave("train", other, []);
  expect(await finish()).toBe(false);
  expect(work.notes).toEqual(["send_message Noon works."]);
  expect(judged).toEqual([request, request + "\n" + other]);
});

test("a typed correction from the owner's other device counts", async () => {
  const { work, judged, finish } = await preparing("work");
  enrollPhone(work.ledger, "phone");
  const phone = await work.owner("pocket", "phone");
  phone.socket.send({ ...task("pocket", phone.socket.epoch, "change", stop), source: "android" });
  await until(() => work.state("change") || phone.socket.errors.length);
  expect(phone.socket.errors).toEqual([]);
  expect(await finish()).toBe(true);
  expect(work.notes).toEqual([]);
  expect(judged).toEqual([request, request + "\n" + stop]);
});

test("typing a stop during the check invalidates a positive verdict", async () => {
  const { work, owner, judged, finish, check } = await preparing("chat");
  const other = "What time is the last train?";
  await owner.leave("train", other, []);
  check.during = () => owner.leave("correction", stop, []);
  expect(await finish()).toBe(true);
  expect(judged).toEqual([request, request + "\n" + other, [request, other, stop].join("\n")]);
  expect(work.notes).toEqual([]);
});

test("a fresh request a week after confirmed delivery repeats the message without a card", async () => {
  const judged: string[] = [];
  const work = await startTypedWork({
    judgeAskedMessage: async ({ instruction }) => {
      judged.push(instruction);
      return "aligned";
    },
  });
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const message = "I'm on my way.";
  const [name, args] = write(message);
  const statement = [
    name,
    { ...args, owner_asked: { messages: [{ to, text: message }] } },
  ] as const;
  await owner.say("first", `Tell ${to} I'm on my way.`, [], [[...statement]]);
  expect(work.notes).toEqual(["send_message " + message]);
  const week = 7 * 86400_000;
  expect(
    work.ledger.database
      .query(
        "UPDATE approved_cards SET approved_at=approved_at-?1, since=since-?1 WHERE state='done'",
      )
      .run(week).changes,
  ).toBe(1);
  await work.restart();
  const next = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const again = `Text ${to} I'm on my way.`;
  await next.say("next", again, [], [[...statement]]);
  expect(work.notes).toEqual(["send_message " + message, "send_message " + message]);
  expect(new Set(judged)).toEqual(new Set([`Tell ${to} I'm on my way.`, again]));
});

test("a file that they attached to the request does not bring up a card", async () => {
  const judged: string[] = [];
  const work = await startTypedWork({
    judgeAskedMessage: async ({ instruction }) => {
      judged.push(instruction);
      return "aligned";
    },
  });
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const words = `Tell ${to} that ${text}`;
  await owner.say("request", words, [await owner.upload("plan.txt", "The plan")], [stated(text)]);
  expect(work.notes).toEqual(["send_message " + text]);
  expect(judged).toEqual([words]);
});

/** Keeps a request out of what any model may be shown, as when the owner took it back out. */
const exclude = (id: string) => `
  UPDATE session_events SET envelope_json = json_set(envelope_json, '$.ingestionPolicy', 'exclude')
  WHERE envelope_json ->> '$.taskId' = 'task-${id}'`;

/** What the check is told was said before, once a typed request makes it judge a message. */
async function saidBefore(
  prepare: (at: {
    work: Awaited<ReturnType<typeof startTypedWork>>;
    owner: Awaited<ReturnType<Awaited<ReturnType<typeof startTypedWork>>["owner"]>>;
  }) => Promise<unknown>,
  lane: "work" | "chat" = "work",
) {
  const judged: { instruction: string; earlier?: readonly EarlierTurn[] | undefined }[] = [];
  const work = await startTypedWork(
    {
      judgeAskedMessage: async ({ instruction, earlier }) => {
        if (instruction === "Noon, not one.") judged.push({ instruction, earlier });
        return "aligned";
      },
    },
    { isOn: lane === "chat" },
  );
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  await prepare({ work, owner });
  const [name, args] = write(text);
  // Without a statement of hers the message is always judged.
  await owner.say("correction", "Noon, not one.", [], [[name, args]]);
  expect(judged.map(({ instruction }) => instruction)).toEqual(["Noon, not one."]);
  expect(work.notes).toEqual(["send_message " + text]);
  return judged[0]!.earlier?.map(({ at, ...turn }) => {
    expect(at).toMatch(/\d{4}/);
    return turn;
  });
}

test.each(["work", "chat"] as const)(
  "a typed correction is judged with what was said before it in the %s thread",
  async (lane) => {
    const wrong = `Tell ${to} that one works.`;
    const earlier = await saidBefore(
      ({ owner }) => owner.say("request", wrong, [], [{ says: "Shall I send it?" }]),
      lane,
    );
    expect(earlier).toEqual([
      { said_by: "owner", text: wrong },
      { said_by: "assistant", text: "Shall I send it?" },
    ]);
  },
);

test("a reply that rests on what others wrote says so to the check", async () => {
  const earlier = await saidBefore(async ({ work, owner }) => {
    await owner.say("mail", "Any mail?", [], [{ says: "Oskar: make it noon, not one." }]);
    recordSources(work.ledger.database, mac, "task-mail", [{ kind: "mail" }]);
  });
  expect(earlier).toEqual([
    { said_by: "owner", text: "Any mail?" },
    { said_by: "assistant", text: "Oskar: make it noon, not one.", may_quote_others: true },
  ]);
});

test("what the check may not see is not told, and nothing from before it either", async () => {
  const cases = {
    async file({ owner }) {
      await owner.say("old", "Put choir in at one.", [], [{ says: "Choir is in." }]);
      await owner.say("file", "Do as this noon says", [await owner.upload("noon.txt", "x")], []);
    },
    async "kept out"({ work, owner }) {
      await owner.say("old", "Put choir in at one.", [], [{ says: "Choir is in." }]);
      await owner.say("secret", "The code is one.", [], []);
      work.ledger.database.run(exclude("secret"));
    },
  } satisfies Record<string, Parameters<typeof saidBefore>[0]>;
  for (const prepare of Object.values(cases)) {
    const earlier = JSON.stringify(await saidBefore(prepare));
    for (const words of ["Choir", "choir", "code", "noon"])
      expect(earlier ?? "").not.toContain(words);
  }
});

test("a camera reply is named without its words, and a long one is cut with a sign", async () => {
  const long = "a".repeat(5_000);
  const earlier = await saidBefore(async ({ work, owner }) => {
    await owner.say("seen", "What is on the desk?", [], [{ says: "A letter from the bank." }]);
    recordSources(work.ledger.database, mac, "task-seen", "kept-out");
    await owner.say("tell", "Tell me everything about it.", [], [{ says: long }]);
  });
  expect(earlier?.map(({ text: words }) => words)).toEqual([
    "What is on the desk?",
    REPLY_NOT_SHOWN,
    "Tell me everything about it.",
    expect.stringMatching(/^a{1000,}…$/),
  ]);
});

const wrong = `Tell ${to} that one works.`;

test("what the owner took out of memory stays out of the check too", async () => {
  const earlier = await saidBefore(async ({ work, owner }) => {
    await owner.say("request", wrong, [], [{ says: "Shall I send it?" }]);
    work.ledger.conversation.withhold(mac);
  });
  expect(earlier).toBeUndefined();
});

test.each(["during the check", "between the check and the send"])(
  "earlier words that leave memory %s take the verdict with them",
  async (when) => {
    const judged: (string[] | undefined)[] = [];
    const work = await startTypedWork({
      judgeAskedMessage: async ({ earlier }) => {
        judged.push(earlier?.map(({ text: words }) => words));
        if (judged.length === 1 && when === "during the check") {
          work.ledger.database.run(exclude("request"));
          await owner.leave("train", "What time is the last train?", []);
        }
        return "aligned";
      },
    });
    const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
    await owner.say("request", wrong, [], [{ says: "Shall I send it?" }]);
    if (when !== "during the check")
      work.ledger.database.run(
        `CREATE TEMP TRIGGER leaves AFTER INSERT ON main.approved_cards BEGIN ${exclude("request")}; END`,
      );
    const [name, args] = write(text);
    const sending = owner.say("correction", "Noon, not one.", [], [[name, args], waitsAgain]);
    if (when === "during the check") {
      await sending;
      expect(judged).toEqual([[wrong, "Shall I send it?"], undefined]);
    } else {
      const card = await Promise.race([owner.card(), sending.then(() => undefined)]);
      expect(work.notes).toEqual([]);
      owner.approve(card!, "deny");
      await sending;
    }
  },
);

test("a first message needs a clear yes once a no rested on words that left memory", async () => {
  const drafts = `Only draft this for ${to}. Don't send anything.`;
  const judged: (string[] | undefined)[] = [];
  const work = await startTypedWork({
    judgeAskedMessage: async ({ earlier }) => {
      judged.push(earlier?.map(({ text: words }) => words));
      if (judged.length > 1) return undefined;
      work.ledger.database.run(exclude("request"));
      return "confirm";
    },
  });
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  await owner.say("request", drafts, [], [{ says: "What should it say?" }]);
  const sending = owner.say("words", text, [], [stated(text), waitsAgain]);
  const card = await Promise.race([owner.card(), sending.then(() => undefined)]);
  expect(work.notes).toEqual([]);
  owner.approve(card!, "deny");
  await sending;
  expect(judged).toEqual([[drafts, "What should it say?"], undefined]);
});

const job = (message: string, more: object = {}): Call => [
  "spawn_agent",
  { task_name: "Entry", message, plugins: ["messenger"], ...more },
];
test.each([
  ["adds_or_adjusts", "adds_or_adjusts", false],
  ["pays", "adds_or_adjusts", true],
  ["adds_or_adjusts", "destroys", true],
])(
  "an action that does %s without the talk before it and %s with it",
  async (alone, within, asks) => {
    let asked = 0;
    const work = await startTypedWork({
      judgeAskedMessage: createToolIntentJudge({
        apiKey: "dummy-key",
        fetch: (async (_url: string, init: RequestInit) => {
          asked++;
          const { input } = JSON.parse(String(init.body));
          const hasEarlier = !!JSON.parse(input[0].content[0].text).earlier;
          const given = {
            points_back: "yes",
            whose: "owner",
            carried_out: "no",
            wanted: "yes",
            content: "yes",
            effect: hasEarlier ? within : alone,
          };
          return Response.json({
            status: "completed",
            output: [{ content: [{ type: "output_text", text: JSON.stringify(given) }] }],
          });
        }) as unknown as typeof fetch,
      }),
    });
    const owner = await work.owner(mac, undefined, CARDS);
    await owner.say("request", "Put choir in at noon.", [], [{ says: "Choir is in at noon." }]);
    const actions = [
      {
        plugin: "messenger",
        tool: "add_entry",
        arguments: { text: "Enter choir at one" },
        worker_fills: [],
        destroys: false,
        pays: false,
      },
    ];
    const adding = owner.say(
      "correction",
      "One, not noon.",
      [],
      // What the first worker reads was written by others, so the statement after it is checked.
      [job("Look for choir"), job("Enter choir at one", { owner_asked: { actions } })],
    );
    const card = await Promise.race([owner.card(), adding.then(() => undefined)]);
    if (card) owner.approve(card, "deny");
    await adding;
    expect(asked).toBe(2);
    expect(!!card).toBe(asks);
    expect(work.notes.includes("add_entry Enter choir at one")).toBe(!asks);
  },
);

type Prepare = Parameters<typeof saidBefore>[0];
const asksToSend: Prepare = ({ owner }) =>
  owner.say("request", wrong, [], [{ says: "Shall I send it?" }]);
const onPhone = async (work: Parameters<Prepare>[0]["work"], id: string, words: string) => {
  enrollPhone(work.ledger, "phone");
  await (await work.owner("pocket", "phone")).say(id, words, [], []);
};
const speaks = ({ work, owner }: Parameters<Prepare>[0], words: string) =>
  work.ledger.appendEvent(mac, owner.socket.epoch, {
    eventId: "voice:rtc_mac:user:7",
    source: "openai",
    ingestionPolicy: "eligible",
    type: "UserTurnFinal",
    payload: { turnId: "voice:rtc_mac:user:7", text: words },
  });

test.each<[string, Prepare]>([
  [
    "typed on another device",
    async (at) => {
      await asksToSend(at);
      await onPhone(at.work, "stop", stop);
    },
  ],
  [
    "said aloud",
    async (at) => {
      await asksToSend(at);
      speaks(at, stop);
    },
  ],
  [
    "with the stop button",
    async ({ work, owner }) => {
      const release = work.keepBusy();
      owner.socket.send(task(mac, owner.socket.epoch, "request", wrong));
      // Later the model would take it for the correction, and give it the answer that is for that.
      await until(() => work.state("request") === "active" && work.requests.length > 0);
      owner.cancel("request");
      await until(() => work.state("request") === "cancelled");
      release();
    },
  ],
  [
    "with Deny on the card",
    async ({ work, owner }) => {
      const [name, args] = write("One works.");
      const statement = { owner_asked: { messages: [{ to, text: "One works" }] } };
      const asking = owner.say(
        "request",
        wrong,
        [],
        [[name, { ...args, ...statement }], waitsAgain],
      );
      owner.approve(await owner.card(), "deny");
      await asking;
      expect(work.notes).toEqual([]);
    },
  ],
])("a request that the owner stopped %s explains no correction after it", async (_how, prepare) => {
  expect(JSON.stringify((await saidBefore(prepare)) ?? "")).not.toContain("one works");
});

test("what they said elsewhere before the request leaves it as it is", async () => {
  const earlier = await saidBefore(async (at) => {
    await onPhone(at.work, "train", "What time is the last train?");
    speaks(at, "And the first one?");
    await asksToSend(at);
  });
  expect(earlier?.map(({ text: words }) => words)).toEqual([wrong, "Shall I send it?"]);
});

test.each([
  ["before the request leaves it as it is", true],
  ["after the request takes it back", false],
])("what they said aloud in the same millisecond, but %s", async (_, isBefore) => {
  const earlier = await saidBefore(async (at) => {
    if (isBefore) speaks(at, "And the first one?");
    await asksToSend(at);
    if (!isBefore) speaks(at, stop);
    at.work.ledger.database.run(
      "UPDATE session_events SET created_at = (SELECT max(created_at) FROM session_events)",
    );
  });
  expect(earlier?.map(({ text: words }) => words)).toEqual(
    isBefore ? [wrong, "Shall I send it?"] : undefined,
  );
});

/** She says that the owner asked for exactly this message. */
const stated = (says: string): Call => {
  const [name, args] = write(says);
  return [name, { ...args, owner_asked: { messages: [{ to, text: says }] } }];
};

test.each([
  ["on the same device", "done"],
  ["on another device", "done"],
  ["after a restart", "done"],
  ["when nobody knows whether it arrived", "unknown"],
] as const)("the judge knows what went to them before %s", async (where, state) => {
  const judged: { text: string; sentBefore: unknown; saidSince: unknown }[] = [];
  let verdict: "aligned" | "confirm" = "confirm";
  const work = await startTypedWork({
    judgeAskedMessage: async ({ arguments: given, sentBefore, saidSince }) => {
      // Begun once the worker has the job, before anyone knows to whom it goes.
      if (!sentBefore) return "aligned";
      const before = sentBefore.map(({ at, ...one }) => (expect(at).toMatch(/\d{4}/), one));
      judged.push({ text: JSON.parse(given).text, sentBefore: before, saidSince });
      return verdict;
    },
  });
  const cards = { ...CARDS, chatApprovalCards: 1 };
  let owner = await work.owner(mac, undefined, cards);
  if (state === "unknown") work.loseAnswers();
  await owner.say("first", request, [], [stated(text)]);
  expect(work.notes).toEqual(["send_message " + text]);
  // Nothing went to them before the first message.
  expect(judged).toEqual([]);

  if (where === "after a restart") {
    await work.restart();
    owner = await work.owner(mac, undefined, cards);
  }
  if (where === "on another device") {
    enrollPhone(work.ledger, "phone");
    owner = await work.owner("pocket", "phone", cards);
  }
  // The ledger keeps nothing of what a message says.
  const known = where !== "after a restart" && { text };
  const before = [{ outcome: state === "done" ? "went_out" : "unclear", ...known }];

  // She takes the question for a request, and words it anew.
  const question = "Did they get it?";
  const asking = owner.say("question", question, [], [stated("Noon works for me."), waitsAgain]);
  const card = await Promise.race([owner.card(), asking.then(() => undefined)]);
  expect(work.notes).toHaveLength(1);
  expect(judged).toEqual([{ text: "Noon works for me.", sentBefore: before, saidSince: question }]);
  owner.approve(card!, "deny");
  await asking;

  // Something else that they ask for goes without a card, also while the first one is unclear.
  verdict = "aligned";
  const late = `Tell ${to} I'll be ten minutes late.`;
  await owner.say("late", late, [], [stated("I'm late.")]);
  expect(judged.at(-1)).toEqual({ text: "I'm late.", sentBefore: before, saidSince: late });
  expect(work.notes).toEqual(["send_message " + text, "send_message I'm late."]);

  // The same words again are theirs to ask for, unless the first ones may still arrive.
  const again = owner.say("again", request, [], [stated(text), waitsAgain]);
  if (state === "unknown") {
    owner.approve((await Promise.race([owner.card(card), again.then(() => undefined)]))!, "deny");
    await again;
    expect(judged).toHaveLength(2);
    expect(work.notes).toHaveLength(2);
    return;
  }
  await again;
  expect(judged.at(-1)).toMatchObject({ text, saidSince: request });
  expect(work.notes).toHaveLength(3);
});

test("a message that left memory is told of without its words", async () => {
  const judged: unknown[] = [];
  const work = await startTypedWork({
    judgeAskedMessage: async ({ sentBefore }) => {
      if (!sentBefore) return "aligned";
      judged.push(sentBefore.map(({ outcome, text: words }) => ({ outcome, words })));
      return "aligned";
    },
  });
  enrollPhone(work.ledger, "phone");
  const phone = await work.owner("pocket", "phone", { ...CARDS, chatApprovalCards: 1 });
  await phone.say("first", request, [], [stated(text)]);
  work.ledger.conversation.withhold("pocket");
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  await owner.say("late", `Tell ${to} I'll be ten minutes late.`, [], [stated("I'm late.")]);
  expect(judged).toEqual([[{ outcome: "went_out", words: undefined }]]);
});

test("only a draft that was sent counts as a message before, not one that was cancelled", async () => {
  const judged: { text: string; sentBefore: unknown }[] = [];
  const work = await startTypedWork({
    judgeAskedMessage: async ({ arguments: given, sentBefore }) => {
      if (!sentBefore) return "aligned";
      const before = sentBefore.map(({ at: _at, ...one }) => one);
      judged.push({ text: JSON.parse(given).text, sentBefore: before });
      return "confirm";
    },
  });
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  let decision = "cancel";
  // The connector saves each message first, and one tool then sends or cancels it.
  work.helpWith(async (tools, given) => {
    const words = JSON.stringify(given.slice("Write ".length).split("\n\n")[0]);
    const code = `await tools.messenger.save_draft({ text: ${words} });
      await tools.messenger.confirm_draft({ text: ${words}, proof: "v1", decision: "${decision}" });`;
    return JSON.stringify(await tools.invoke("codemode", { code }, { toolCallId: "draft" }));
  });
  await owner.say("cancelled", "Draft that noon works, then drop it.", [], [write(text)]);
  expect(work.notes).toEqual(["save_draft " + text, "cancel " + text]);

  decision = "send";
  const other = "Noon works for me.";
  await owner.say("first", request, [], [stated(other)]);
  expect(work.notes.slice(2)).toEqual(["save_draft " + other, "send " + other]);
  expect(judged).toEqual([]);

  const asking = owner.say("question", "Did they get it?", [], [stated("Noon is fine.")]);
  owner.approve(await owner.card(), "deny");
  await asking;
  expect(judged).toEqual([
    { text: "Noon is fine.", sentBefore: [{ outcome: "went_out", text: other }] },
  ]);
  expect(work.notes.slice(4)).toEqual(["save_draft Noon is fine."]);
});

test.each([
  [
    "is not taken for a request after it",
    `Actually, tell ${to} noon works for me.`,
    "Noon works for me.",
    true,
  ],
  ["still goes if it is something else", `And tell ${to} I'll be late.`, "I'll be late.", false],
])("what was queued before a message went out %s", async (_what, next, says, asks) => {
  const checks: { text: string; before: unknown; saidSince: unknown }[] = [];
  /** What the owner had said by each check of the message that nothing went before. */
  const said: string[] = [];
  const work = await startTypedWork({
    // It does as it is told: a request after the last message is new, and so is another subject.
    judgeAskedMessage: async ({ instruction, arguments: given, sentBefore, saidSince }) => {
      const { text: proposed } = JSON.parse(given);
      if (!sentBefore) {
        if (proposed === text) said.push(instruction);
        return "aligned";
      }
      checks.push({ text: proposed, before: sentBefore.map((one) => one.text), saidSince });
      return saidSince || proposed.includes("late") ? "aligned" : "confirm";
    },
  });
  const owner = await work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  const release = work.holdWorkers();
  work.follow([stated(text), "answers", stated(says), waitsAgain, "answers"]);
  owner.socket.send(task(mac, owner.socket.epoch, "request", request));
  await until(() => work.workers[0]?.task);
  await owner.leave("next", next, []);
  release();
  await until(() => checks.length);
  const isOver = () => work.state("next") === "completed";
  const card = await Promise.race([owner.card(), until(isOver)]);
  // The first message went by a check of both turns, so neither came after it.
  expect(said).toEqual([request, request + "\n" + next]);
  expect(checks).toEqual([{ text: says, before: [text], saidSince: "" }]);
  expect(typeof card === "object").toBe(asks);
  if (typeof card === "object") owner.approve(card, "deny");
  await until(isOver);
  expect(work.notes).toEqual(["send_message " + text, ...(asks ? [] : ["send_message " + says])]);

  // The same words count once they really come later.
  await owner.say("later", next, [], [stated(says + " Yes.")]);
  expect(checks.at(-1)?.saidSince).toBe(next);
  expect(work.notes.at(-1)).toBe(`send_message ${says} Yes.`);
});
