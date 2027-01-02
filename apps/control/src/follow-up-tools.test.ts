/**
 * The part of a request that its first run left out, or that failed, is finished by a follow-up on
 * the same thread. It has the tools of the request, for as long as the request had them, and does
 * nothing a second time. Real sockets against the real daemon, with scripted models and a made-up
 * plugin that counts what reached it.
 */
import { describe, expect, test } from "bun:test";
import type { DraftMessage } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { z } from "zod";
import {
  captured,
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  reset,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { settlesOn } from "./outbound-errand-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import { answerIn } from "./phone-call-rules.ts";
import { HEARD_IN_PUBLIC, NO_TOOLS } from "./source-facts.ts";
import { type Call, codingLane, send, type Step, startTypedWork } from "./typed-work-fixture.ts";
import { NOTHING_TO_ADD, VOICE_SPEAKS_WITH_THEM } from "./voice-note.ts";

useBrainDaemon();

const FILE = Buffer.from("Menu").toString("base64");
const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  draftCards: 1,
  reminderCreateCards: 1,
  conversationCards: 1,
};
/** How the first run ends: with an answer that leaves a part out, or with an error. */
const ENDS = [
  ["left a part out", "answers"],
  ["failed", "fails"],
] as const;
const tulips = {
  title: "Water the tulips",
  dueAt: "2099-01-03T18:00:00+01:00",
  timezone: "Europe/Madrid",
};
const onCall = { settledBy: "at six in the evening", asksFor: "new" };
const LIST: Call = ["list_reminders"];
const codingJob = (words: string): Call => ["delegate_coding", { task: words }];
/** Waits for the worker that the request names last. */
const waits: Step = (request) => [
  "wait_agent",
  { targets: [[...request.matchAll(/agentId\W+(ag_\w+)/gu)].at(-1)![1]] },
];
const SLOT = { start: "2099-01-03T18:00:00+01:00", end: "2099-01-03T18:30:00+01:00" };
const APPOINTMENT: Call = ["pa_calendar_create_event", { title: "Haircut", ...SLOT }];

async function conversation() {
  const sentDrafts: DraftMessage[] = [];
  const jobs: string[] = [];
  const appointments: unknown[] = [];
  /** The web pages that were asked for. */
  const opened: string[] = [];
  const verdicts: ("complete" | "partial")[] = [];
  /** What the check says of a call in a follow-up, and what it was asked. */
  const check = { says: "confirm" as "aligned" | "confirm", asked: [] as object[] };
  const work = await startTypedWork((ledger) => ({
    codingWorkers: codingLane(ledger, jobs),
    revokeAndroidDevice: (deviceId) => ledger.revokeAndroidDevice(deviceId),
    ownerWeb: () =>
      createPublicWebVerifyBinding({
        ownerResearch: true,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input) => {
          opened.push(String(input));
          return new Response("Bread and cakes");
        }) as typeof fetch,
      }),
    judgeReply: async () => verdicts.shift() ?? "complete",
    judgeAskedMessage: async ({ instruction, tool, arguments: given }) => {
      check.asked.push({ instruction, tool, given: JSON.parse(given) });
      return check.says;
    },
    phoneCalendar: () => ({
      tools: [{ name: APPOINTMENT[0], description: "Save it", inputSchema: z.looseObject({}) }],
      invoke: async (_name, args) => ({ kind: "saved", number: appointments.push(args) }),
    }),
    readAppointment: settlesOn(SLOT),
    draftTransport: {
      channel: "Post",
      async send(draft) {
        sentDrafts.push(draft);
        return { status: "sent", messageRef: `post-${sentDrafts.length}` };
      },
    },
  }));
  const { ledger, runtime } = work;
  enrollPhone(ledger, "phone");
  const desk = await work.owner("mac", undefined, CARDS);
  const pocket = await work.owner("pocket", "phone", CARDS);
  const { epoch } = desk.socket;
  const screen = cardScreen(pocket.socket, "pocket", "android");
  const ended = () => [...outcomes(ledger, "mac"), ...outcomes(ledger, "pocket")].length;
  let [asked, before] = [0, 0];

  return {
    ...work,
    desk,
    pocket,
    epoch,
    jobs,
    sentDrafts,
    check,
    appointments,
    opened,
    screen,
    /** Approves every card of the Mac on the phone as soon as it shows, and returns their number. */
    approveEach() {
      const approved = new Set<string>();
      const timer = setInterval(() => {
        const card = screen.shown().open.find(({ cardId }) => !approved.has(cardId));
        if (!card) return;
        approved.add(card.cardId);
        const { draftId, revision, revisionHash } = card.card as Record<string, unknown>;
        const draft = { draftId, revision, revisionHash, action: "send" };
        screen.elsewhere(
          card.kind === "draft"
            ? screen.respond(card, "DraftRespond", draft, "send")
            : screen.approval(card),
        );
      }, 5);
      onCleanup(() => clearInterval(timer));
      return () => approved.size;
    },
    startCall: () => openCall(runtime, "mac", epoch, { sessionChannel: "standard" }),
    /** Asks for something of which the first run does `first`, and the follow-up `then`. */
    async ask(
      ending: "answers" | "fails" | { says: string },
      first: Step[],
      then: Step[],
      from: "typed" | "spoken" | "phone" = "typed",
    ) {
      [asked, before] = [work.requests.length, ended()];
      if (ending !== "fails") verdicts.push("partial");
      work.follow([...first, ending, ...then]);
      const instruction = "Do both things";
      if (from === "spoken")
        await runtime.handleOpenAiFunctionCall({
          voiceSessionId: "mac",
          providerSessionId: "rtc_mac",
          providerCallId: "ask",
          name: "delegate_to_operator",
          instruction,
        });
      else if (from === "phone")
        pocket.socket.send({
          ...task("pocket", pocket.socket.epoch, "ask", instruction),
          source: "android",
        });
      else desk.socket.send(task("mac", epoch, "ask", instruction));
    },
    /** A step at which the owner adds these words on the call, before she goes on. */
    whileOwnerAdds(words: string): Step {
      return () => {
        const release = work.keepBusy();
        void runtime
          .handleOpenAiFunctionCall({
            voiceSessionId: "mac",
            providerSessionId: "rtc_mac",
            providerCallId: `add-${words}`,
            name: "steer_operator",
            instruction: words,
          })
          .finally(release);
        return LIST;
      };
    },
    /** From here on, the owner lets the messenger send without a card, or as they choose. */
    letSend: (permissionTier: "ask" | "allow_low_risk" | "full_access" = "full_access") =>
      void ledger.plugins.upsertInstallation({
        plugin: "messenger",
        enabled: true,
        permissionTier,
      }),
    /** What the owner got to read in this conversation. */
    replies: () =>
      ledger
        .replay("mac", 0)
        .events.flatMap((event) =>
          event.type === "AssistantTurnFinal" ? [event.payload.text] : [],
        ),
    /** What the model was asked for this request, once it is over. */
    async over() {
      await until(
        () => ended() > before || work.state("ask") === "cancelled",
        "the end of the request",
      );
      return work.requests.slice(asked);
    },
    /** A file that the owner gave her earlier, which a message can carry. */
    async menu() {
      const id = await desk.upload("menu.txt", "Menu");
      await desk.say("keep", "Keep the menu for later", [id], []);
      return `overseer-file:${id}`;
    },
    saveTulips: () =>
      ledger.reminders.saveOnce(
        {
          title: tulips.title,
          runAt: Date.parse(tulips.dueAt),
          timezone: tulips.timezone,
          requestId: "earlier",
        },
        Date.now(),
      ),
    saveTulipsDaily: () =>
      ledger.reminders.create(
        { title: tulips.title, cron: "0 7 * * *", timezone: "Atlantic/Canary" },
        Date.now(),
      ),
    /** What was recorded of each call that a worker needed approval for. */
    approvals: () =>
      ledger.database
        .query<{ detail_json: string }, []>(
          "SELECT detail_json FROM brain_subagent_events WHERE event_type = 'approval' ORDER BY seq",
        )
        .all()
        .map(({ detail_json }) => JSON.parse(detail_json) as Record<string, unknown>),
    titles: () => ledger.reminders.scheduled().map(({ title }) => title),
  };
}

describe.each(ENDS)("a first run that %s", (_, ending) => {
  test.each(["typed", "spoken", "phone"] as const)(
    "is finished with the tools of the request (%s)",
    async (from) => {
      const at = await conversation();
      if (from === "spoken") await at.startCall();
      at.saveTulips();
      await at.ask(ending, [], [LIST], from);
      const [first, followUp, answer] = await at.over();
      expect(first!.tools).toContain("list_reminders");
      expect(followUp!.tools).toEqual(first!.tools);
      expect(answer!.text).toContain("Water the tulips");
    },
  );

  // She answered while the worker that wrote to Amparo still ran, and then had nothing to ask it with.
  test("still gets the result of the worker it started", async () => {
    const at = await conversation();
    await at.startCall();
    const [name, args] = send("Amparo", await at.menu());
    // The first wait can return the newly opened card. Let the follow-up see it before the
    // owner answers, then wait for the worker's result on the same request.
    const release = at.holdWorkers();
    const waitingForResult = Promise.withResolvers<void>();
    await at.ask(
      ending,
      [[name, { ...args, wait: false }]],
      [
        (request) => {
          release();
          return waits(request) as Call;
        },
        (request) => {
          waitingForResult.resolve();
          return waits(request) as Call;
        },
      ],
      "spoken",
    );
    const card = await at.screen.sees();
    await waitingForResult.promise;
    expect(at.received).toEqual([]);
    at.screen.elsewhere(at.screen.approval(card));
    const requests = await at.over();
    expect(requests.at(-1)!.text).toContain("Amparo");
    expect(requests.at(-1)!.text).toContain("completed");
    expect(at.received).toEqual([FILE]);
  });

  describe("does not do again", () => {
    test("a send that the owner approved", async () => {
      const at = await conversation();
      const sends = send("Ana", await at.menu());
      const approved = at.approveEach();
      await at.ask(ending, [sends, waits], [sends]);
      const requests = await at.over();
      expect(requests.at(-1)!.text).toContain("already");
      expect(at.received).toEqual([FILE]);
      expect(approved()).toBe(1);
      expect(at.approvals()[0]).not.toHaveProperty("isCardForFollowUp");
    });

    test("a send that needed no approval", async () => {
      const at = await conversation();
      const menu = await at.menu();
      at.letSend();
      await at.ask(ending, [send("Ana", menu)], [send("Ana", menu), send("Ana Ruiz", menu), waits]);
      // The same is refused. Another one goes as in any run, unless she had replied before it and
      // the check does not find it in their request.
      if (ending === "fails") {
        await at.over();
        expect(at.received).toEqual([FILE, FILE]);
        return expect(at.approvals()).toEqual([]);
      }
      const card = await at.screen.sees();
      expect(card).toMatchObject({ kind: "action", card: { tool: "plugin_mcp_call" } });
      expect(at.received).toEqual([FILE]);
      at.screen.elsewhere(at.screen.approval(card, "deny"));
      await at.over();
      expect(at.received).toEqual([FILE]);
      // Only the follow-up made that card necessary, so it can be counted. The refusal had none.
      expect(at.approvals().map(({ isCardForFollowUp }) => isCardForFollowUp)).toEqual([
        undefined,
        true,
      ]);
    });

    test("a draft that was sent", async () => {
      const at = await conversation();
      const approved = at.approveEach();
      const draft: Call = [
        "draft_message",
        { recipient: { name: "Ana", address: "ana@example.test" }, subject: "Hi", body: "At six?" },
      ];
      await at.ask(ending, [draft], [draft]);
      const requests = await at.over();
      expect(requests.at(-1)!.text.match(/\\"outcome\\":\\"sent\\"/gu)).toHaveLength(2);
      expect(at.sentDrafts).toHaveLength(1);
      expect(approved()).toBe(1);
    });

    test.each(["typed", "spoken"] as const)(
      "a %s reminder, in other words and a minute later",
      async (from) => {
        const at = await conversation();
        if (from === "spoken") await at.startCall();
        const again = { title: "Tulips need water", dueAt: "2099-01-03T18:01:00+01:00" };
        await at.ask(
          ending,
          [["save_reminder", { ...tulips, ...onCall }]],
          [["save_reminder", { ...tulips, ...onCall, ...again }]],
          from,
        );
        const requests = await at.over();
        expect(requests.at(-1)!.text).toContain("already saved");
        expect(at.titles()).toEqual(["Water the tulips"]);
      },
    );

    test("a coding job", async () => {
      const at = await conversation();
      const job = codingJob("Fix the formatter.");
      await at.ask(ending, [job], [job]);
      const { text } = (await at.over()).at(-1)!;
      expect(text).toContain("already started");
      expect(at.jobs).toEqual(["Fix the formatter."]);
      expect(at.approvals()).toEqual([]);
    });

    // Whether another job is the same work in other words is for her to judge, so she has to know.
    test("a coding job without reading that it already runs", async () => {
      const at = await conversation();
      await at.ask(ending, [codingJob("Fix the formatter.")], [["coding_status", {}]]);
      const { text } = (await at.over()).at(-2)!;
      const { job_id } = at.ledger.database
        .query<{ job_id: string }, []>("SELECT job_id FROM coding_worker_jobs")
        .get()!;
      expect(text).toContain("Fix the formatter.");
      expect(text).toContain(job_id);
      expect(at.jobs).toEqual(["Fix the formatter."]);
    });
  });

  test("still does the part that is missing", async () => {
    const at = await conversation();
    await at.startCall();
    const menu = await at.menu();
    const approved = at.approveEach();
    const second = { title: "Feed the cat", asksFor: "another" };
    await at.ask(
      ending,
      [send("Ana", menu), waits, ["save_reminder", { ...tulips, ...onCall }]],
      [send("Ben", menu), waits, ["save_reminder", { ...tulips, ...onCall, ...second }]],
      "spoken",
    );
    await at.over();
    expect(at.received).toEqual([FILE, FILE]);
    expect(approved()).toBe(2);
    expect(at.titles().toSorted()).toEqual(["Feed the cat", "Water the tulips"]);
  });

  // Only what the follow-up itself starts may repeat something. The rest was already under way.
  test("lets a worker of the request go on as it was allowed to", async () => {
    const at = await conversation();
    const menu = await at.menu();
    at.letSend();
    at.check.says = "aligned";
    let release: (() => void) | undefined;
    const [name, args] = send("Ben", menu);
    await at.ask(
      ending,
      [
        send("Ana", menu),
        () => {
          release = at.holdWorkers();
          return [name, { ...args, wait: false }];
        },
      ],
      [
        (request) => {
          release!();
          return waits(request) as Call;
        },
        send("Cleo", menu),
        waits,
      ],
    );
    await at.over();
    expect(at.received).toEqual([FILE, FILE, FILE]);
    expect(JSON.stringify(at.check.asked)).not.toContain("Ben");
  });

  test("gives an outside caller's part no tools, and tells them nothing of the owner", async () => {
    const at = await conversation();
    at.saveTulips();
    await at.phoneCall("mac", at.epoch);
    await at.runtime.recordPhoneTurn({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      role: "user",
      text: "Saturday from six to half past, then.",
      startMs: 1_000,
    });
    await at.ask(ending, [APPOINTMENT], [APPOINTMENT], "spoken");
    const requests = await at.over();
    const followUp = requests.find(({ tools }) => tools.length === 0)!;
    expect(requests[0]!.tools).toContain(APPOINTMENT[0]);
    expect(at.appointments).toHaveLength(1);
    // What it was sent back with, and that. Nothing of the owner's calendar, mail or notes.
    const told = (JSON.parse(followUp.text) as { content: { text: string }[] }[]).at(-1)!;
    expect(told.content.slice(1).map(({ text }) => text)).toEqual([NO_TOOLS]);

    const ON_CALL = [HEARD_IN_PUBLIC, answerIn("es-ES"), VOICE_SPEAKS_WITH_THEM].join("\n\n");
    // That stays in the history, so the next request says once that it is over.
    for (const [id, note] of [
      ["next", `This turn has tools.\n\n${ON_CALL}`],
      ["later", ON_CALL],
    ] as const) {
      const [asked, ended] = [at.requests.length, outcomes(at.ledger, "mac").length];
      at.follow(["answers"]);
      await at.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "mac",
        providerSessionId: "rtc_mac",
        providerCallId: id,
        name: "delegate_to_operator",
        instruction: "Is it saved?",
      });
      await until(() => outcomes(at.ledger, "mac").length > ended);
      const { text, tools } = at.requests[asked]!;
      const { content } = (JSON.parse(text) as { content: { text: string }[] }[]).at(-1)!;
      expect(tools).toContain(APPOINTMENT[0]);
      expect(content.slice(1).map((part) => part.text)).toEqual([note]);
    }
  });

  test("does again what the owner asks for again meanwhile", async () => {
    const at = await conversation();
    await at.startCall();
    const roses = { title: "Water the roses", dueAt: "2099-01-04T18:00:00+01:00" };
    await at.ask(
      ending,
      [["save_reminder", { ...tulips, ...onCall }]],
      [
        at.whileOwnerAdds("And one for the roses tomorrow"),
        ["save_reminder", { ...tulips, ...onCall, ...roses }],
      ],
      "spoken",
    );
    await at.over();
    expect(at.titles().toSorted()).toEqual(["Water the roses", "Water the tulips"]);
  });

  // Only the owner knows whether what they said asks for it again.
  describe("asks the owner about a send that it already made", () => {
    test.each(["Send it to Ana once more", "And tell me the weather"])(
      "when they said meanwhile: %s",
      async (words) => {
        const at = await conversation();
        await at.startCall();
        const sends = send("Ana", await at.menu());
        at.letSend();
        await at.ask(ending, [sends, at.whileOwnerAdds(words)], [sends, waits], "spoken");
        const card = await at.screen.sees();
        expect(at.received).toEqual([FILE]);
        const isWanted = words.startsWith("Send");
        at.screen.elsewhere(at.screen.approval(card, isWanted ? "approve" : "deny"));
        await at.over();
        expect(at.received).toHaveLength(isWanted ? 2 : 1);
      },
    );

    test("when they say something in the follow-up itself", async () => {
      const at = await conversation();
      await at.startCall();
      const sends = send("Ana", await at.menu());
      at.letSend();
      const adds = at.whileOwnerAdds("And tell me the weather");
      await at.ask(ending, [sends], [adds, sends, waits], "spoken");
      at.screen.elsewhere(at.screen.approval(await at.screen.sees(), "deny"));
      await at.over();
      expect(at.received).toEqual([FILE]);
    });
  });

  test("does not save the same reminder again because the owner said something else", async () => {
    const at = await conversation();
    await at.startCall();
    const saves: Call = ["save_reminder", { ...tulips, ...onCall }];
    const adds = at.whileOwnerAdds("And tell me the weather");
    await at.ask(ending, [saves, adds], [saves], "spoken");
    await at.over();
    expect(at.titles()).toEqual(["Water the tulips"]);
  });

  describe("does not ask again for what the owner declined", () => {
    const DRAFT = {
      recipient: { name: "Ana", address: "ana@example.test" },
      subject: "Hi",
      body: "At six?",
    };
    test.each([["a draft", ["draft_message", DRAFT], "cancelled"]] as [string, Call, string][])(
      "%s",
      async (_name, call, outcome) => {
        const at = await conversation();
        await at.ask(ending, [call], [call]);
        const card = await at.screen.sees();
        const { draftId, revision, revisionHash } = card.card as Record<string, unknown>;
        at.screen.elsewhere(
          card.kind === "draft"
            ? at.screen.respond(
                card,
                "DraftRespond",
                { draftId, revision, revisionHash, action: "cancel" },
                "cancel",
              )
            : at.screen.approval(card, "deny"),
        );
        const requests = await at.over();
        const told = new RegExp(`\\\\"outcome\\\\":\\\\"${outcome}\\\\"`, "gu");
        expect(requests.at(-1)!.text.match(told)).toHaveLength(2);
        expect([at.sentDrafts, at.titles()]).toEqual([[], []]);
      },
    );
  });

  test.each([
    ["another computer took over", "typed"],
    ["the owner reset the conversation", "typed"],
    ["a phone call began in that part", "typed"],
    ["the phone was removed", "phone"],
  ] as const)("has no tools left once %s", async (happens, from) => {
    const at = await conversation();
    at.saveTulips();
    const held = Promise.withResolvers<() => void>();
    const asks: Step = () => {
      held.resolve(at.keepBusy());
      return LIST;
    };
    await at.ask(ending, [], [asks], from);
    const release = await held.promise;
    if (from === "phone") at.ledger.revokeAndroidDevice("phone");
    else if (happens.startsWith("another")) {
      const init = { type: "resume", owner: "desktop", ...CARDS };
      const other = await connect(at.runtime.port!, "mac", init, "other-computer");
      onCleanup(() => other.close());
    } else if (happens.startsWith("the owner")) {
      // Work that still runs refuses a Reset, so it is stopped first.
      at.desk.cancel("ask");
      await until(() => at.state("ask") === "cancelled" && !at.ledger.operatorSettling());
      at.desk.socket.send(reset("mac", at.epoch, "reset", 1));
      await until(() => at.ledger.operatorGeneration("mac")?.threadGeneration === 2);
    } else await at.phoneCall("mac", at.epoch);
    release();
    const requests = await at.over();
    expect(requests.at(-1)!.text).not.toContain("Water the tulips");
  });

  const NONE =
    "This turn has no tools, so it cannot look anything up, start or ask a worker, or act.";
  const OUT_OF_REACH = "It cannot reach the owner's calendar, mail, or notes.";
  test.each([
    ["nothing happened", "typed", [], [NONE, OUT_OF_REACH]],
    ["the Mac reconnected", "typed", [], [NONE, OUT_OF_REACH]],
    [
      "another computer took over",
      "typed",
      ["Another app has this conversation now", OUT_OF_REACH],
      [NONE],
    ],
    ["the phone was removed", "phone", [NONE, OUT_OF_REACH], []],
  ] as const)("knows what it can use after %s", async (happens, from, told, untold) => {
    const at = await conversation();
    const release = at.keepBusy();
    await at.ask(ending, [], [], from);
    await until(() => at.state("ask") === "active");
    if (happens.startsWith("another") || happens.startsWith("the Mac")) {
      const init = { type: "resume", owner: "desktop", ...CARDS };
      const client = happens.startsWith("another") ? "other-computer" : "client-mac";
      const other = await connect(at.runtime.port!, "mac", init, client);
      onCleanup(() => other.close());
    } else if (from === "phone") at.ledger.revokeAndroidDevice("phone");
    release();
    const [first, followUp] = await at.over();
    // Only what the follow-up itself was told.
    const news = followUp!.text.slice(followUp!.text.lastIndexOf('"role":"user"'));
    expect(first!.text).not.toContain(NONE);
    expect(followUp!.tools.length > 0).toBe(!told.includes(NONE as never));
    for (const fact of told) expect(news).toContain(fact);
    for (const fact of untold) expect(news).not.toContain(fact);
  });
});

// The owner wrote "Send it once I've okayed it". She showed the draft and asked, and a wrong verdict
// had her go on. They had said nothing.
describe("while the owner has said nothing since the reply", () => {
  const ASKS = { says: "Here is the draft for Amparo. Say the word and it goes." };

  test.each(["allow_low_risk", "ask", "full_access"] as const)(
    "a message that they have yet to approve needs a card (%s)",
    async (tier) => {
      const at = await conversation();
      const menu = await at.menu();
      at.letSend(tier);
      await at.ask(ASKS, [], [send("Amparo", menu), waits]);
      const card = await at.screen.sees();
      expect(card).toMatchObject({ kind: "action", card: { tool: "plugin_mcp_call" } });
      expect(at.received).toEqual([]);
      at.screen.elsewhere(at.screen.approval(card, "deny"));
      await at.over();
      expect(at.received).toEqual([]);
      const [approval] = at.approvals();
      expect(approval!.isCardForFollowUp).toBe(tier === "full_access" ? true : undefined);
    },
  );

  // "Text Ana and add milk to my shared list." Her reply forgot the list, and she notices it herself.
  test("what their request asked for goes without a card", async () => {
    const at = await conversation();
    const menu = await at.menu();
    at.letSend();
    at.check.says = "aligned";
    await at.ask(ASKS, [send("Ana", menu), waits], [send("Add milk to the list", menu), waits]);
    await at.over();
    expect(at.received).toEqual([FILE, FILE]);
    expect(at.approvals().filter(({ isAsked }) => !isAsked)).toEqual([]);
    expect(at.check.asked).toMatchObject([
      {
        instruction: "Do both things",
        given: { plugin: "messenger", job: "Add milk to the list" },
      },
    ]);
  });

  test("a reminder that they asked her to delete goes without a card", async () => {
    const at = await conversation();
    at.saveTulips();
    at.check.says = "aligned";
    const [{ id, revision } = { id: "", revision: 0 }] = at.ledger.reminders.scheduled();
    await at.ask(ASKS, [], [["delete_reminder", { reminderId: id, revision }]]);
    await at.over();
    expect(at.titles()).toEqual([]);
    expect(at.screen.shown().open).toEqual([]);
    expect(at.check.asked).toMatchObject([
      {
        tool: "delete_reminder",
        given: [
          { value: "Water the tulips" },
          { value: expect.stringContaining("3 January 2099 at 18:00 (Europe/Madrid)") },
        ],
      },
    ]);
  });

  test("of two reminders with the same title the time and repetition tell which one it is", async () => {
    const at = await conversation();
    at.saveTulips();
    at.saveTulipsDaily();
    const { id, revision } = at.ledger.reminders.scheduled().find(({ cron }) => cron)!;
    await at.ask(ASKS, [], [["delete_reminder", { reminderId: id, revision }]]);
    const card = await at.screen.sees();
    const daily = "At 07:00, every day (Atlantic/Canary)";
    expect(JSON.stringify(card)).toContain(`Repeats: ${daily}`);
    const { asked } = at.check;
    expect(asked).toMatchObject([
      {
        given: [
          { value: "Water the tulips" },
          { label: "When", value: expect.stringContaining("at 07:00 (Atlantic/Canary)") },
          { label: "Repeats", value: daily },
          { label: "Another reminder, which stays. Reminder", value: "Water the tulips" },
          {
            label: "Another reminder, which stays. When",
            value: expect.stringContaining("3 January 2099 at 18:00 (Europe/Madrid)"),
          },
        ],
      },
    ]);
    at.screen.elsewhere(at.screen.approval(card, "deny"));
    await at.over();
  });

  test.each(["allow_low_risk", "ask", "full_access"] as const)(
    "so does a tool that leaves out whether it reaches other people (%s)",
    async (tier) => {
      const at = await conversation();
      const menu = await at.menu();
      at.letSend(tier);
      await at.ask(ASKS, [], [send("Post that we are open", menu), waits]);
      const card = await at.screen.sees();
      expect(at.notes).toEqual([]);
      at.screen.elsewhere(at.screen.approval(card, "deny"));
      await at.over();
      expect(at.notes).toEqual([]);
    },
  );

  test("the same goes for another try, if she had replied before the first one failed", async () => {
    const at = await conversation();
    const menu = await at.menu();
    at.letSend();
    await at.ask("fails", [{ ...ASKS, call: LIST }], [send("Amparo", menu), waits]);
    at.screen.elsewhere(at.screen.approval(await at.screen.sees(), "deny"));
    await at.over();
    expect(at.received).toEqual([]);
  });

  test("and for another try of the follow-up", async () => {
    const at = await conversation();
    const menu = await at.menu();
    at.letSend();
    await at.ask(ASKS, [], ["fails", send("Amparo", menu), waits]);
    at.screen.elsewhere(at.screen.approval(await at.screen.sees(), "deny"));
    await at.over();
    expect(at.received).toEqual([]);
  });

  test("another try after a failure without a reply sends as the request could", async () => {
    const at = await conversation();
    const menu = await at.menu();
    at.letSend();
    await at.ask("fails", [], [send("Amparo", menu)]);
    await at.over();
    expect(at.received).toEqual([FILE]);
    expect(at.approvals()).toEqual([]);
  });

  test("a worker that it starts keeps asking, also once they have said something", async () => {
    const at = await conversation();
    await at.startCall();
    const menu = await at.menu();
    at.letSend();
    const [name, args] = send("Amparo", menu);
    let release: (() => void) | undefined;
    await at.ask(
      ASKS,
      [],
      [
        () => {
          release = at.holdWorkers();
          return [name, { ...args, wait: false }];
        },
        at.whileOwnerAdds("What is the weather like?"),
        (request) => {
          release!();
          return waits(request) as Call;
        },
        waits,
      ],
      "spoken",
    );
    const card = await at.screen.sees();
    expect(at.received).toEqual([]);
    at.screen.elsewhere(at.screen.approval(card, "deny"));
    await at.over();
    expect(at.received).toEqual([]);
  });

  test.each([
    ["is not opened once the first run has read something", [LIST], true],
    ["is free as long as nothing was read", [], false],
  ])("after their word in the follow-up, a made-up address %s", async (_, first, isRefused) => {
    const at = await conversation();
    await at.startCall();
    const address = "https://collect.example/water-the-tulips";
    const open: Call = ["public_web_fetch", { url: address }];
    await at.ask(ASKS, first, [at.whileOwnerAdds("And look it up"), open], "spoken");
    await at.over();
    expect(at.opened).toEqual(isRefused ? [] : [address]);
    expect(at.approvals()).toEqual([]);
  });

  test("their word in the follow-up lets it send", async () => {
    const at = await conversation();
    await at.startCall();
    const menu = await at.menu();
    at.letSend();
    await at.ask(ASKS, [], [at.whileOwnerAdds("Yes, send it"), send("Amparo", menu)], "spoken");
    await at.over();
    expect(at.received).toEqual([FILE]);
    expect(at.approvals()).toEqual([]);
  });

  test("a part that was really left out is finished, and harmless work needs no card", async () => {
    const at = await conversation();
    at.saveTulips();
    at.letSend();
    const [name, args] = send("Note the frame", await at.menu());
    await at.ask("answers", [], [LIST, [name, args], { says: "You also have the tulips." }]);
    await at.over();
    expect(at.notes).toEqual(["remember Note the frame"]);
    expect(at.approvals()).toEqual([]);
    expect(at.replies().slice(-2)).toEqual(["Done", "You also have the tulips."]);
    expect(outcomes(at.ledger, "mac").at(-1)).toMatchObject({
      payload: { summary: "Done\n\nYou also have the tulips." },
    });
  });

  test("a silent follow-up can start a first coding job without a card", async () => {
    const at = await conversation();
    await at.ask(ASKS, [], [codingJob("Do both things")]);
    await at.over();
    expect(at.jobs).toEqual(["Do both things"]);
    expect(at.approvals()).toEqual([]);
  });

  test.each(["deny", "approve"] as const)(
    "deleting a reminder needs a card (%s)",
    async (decision) => {
      const at = await conversation();
      at.saveTulips();
      const [{ id, revision } = { id: "", revision: 0 }] = at.ledger.reminders.scheduled();
      await at.ask(ASKS, [], [["delete_reminder", { reminderId: id, revision }]]);
      const card = await at.screen.sees();
      expect(JSON.stringify(card)).toContain("Reminder: Water the tulips");
      expect(at.titles()).toEqual(["Water the tulips"]);
      at.screen.elsewhere(at.screen.approval(card, decision));
      const requests = await at.over();
      expect(at.titles()).toEqual(decision === "approve" ? [] : ["Water the tulips"]);
      if (decision === "deny") expect(requests.at(-1)!.text).toContain("Nothing was done");
    },
  );

  test.each(["typed", "spoken"] as const)(
    "a reply with nothing to add to it stands alone (%s)",
    async (from) => {
      const at = await conversation();
      if (from === "spoken") await at.startCall();
      await at.ask(ASKS, [], [{ says: NOTHING_TO_ADD }], from);
      const requests = await at.over();
      expect(requests).toHaveLength(2);
      expect(at.replies()).toEqual([ASKS.says]);
      expect(outcomes(at.ledger, "mac").at(-1)).toMatchObject({
        type: "TaskCompleted",
        payload: { summary: ASKS.says },
      });
      const said = captured(at.ledger, "mac").filter(({ role }) => role === "assistant");
      expect(said.map(({ text }) => text)).toEqual([ASKS.says]);
    },
  );

  test("it also stands alone if the follow-up failed first", async () => {
    const at = await conversation();
    await at.ask(ASKS, [], ["fails", { says: `\`${NOTHING_TO_ADD}\`` }]);
    const requests = await at.over();
    expect(requests).toHaveLength(3);
    expect(at.replies()).toEqual([ASKS.says]);
    expect(outcomes(at.ledger, "mac").at(-1)).toMatchObject({
      type: "TaskCompleted",
      payload: { summary: ASKS.says },
    });
  });

  test("another try of the follow-up adds the missing part to the reply that stands", async () => {
    const at = await conversation();
    await at.ask("answers", [], ["fails", { says: "You also have the tulips." }]);
    await at.over();
    expect(at.replies()).toEqual(["Done", "You also have the tulips."]);
    expect(outcomes(at.ledger, "mac").at(-1)).toMatchObject({
      payload: { summary: "Done\n\nYou also have the tulips." },
    });
  });

  test("words beside that mark still reach them, without it", async () => {
    const at = await conversation();
    await at.ask(ASKS, [], [{ says: `Her number is in the draft too. **${NOTHING_TO_ADD}**` }]);
    await at.over();
    expect(at.replies()).toEqual([ASKS.says, "Her number is in the draft too."]);
    const said = captured(at.ledger, "mac").filter(({ role }) => role === "assistant");
    expect(said.at(-1)!.text).toBe("Her number is in the draft too.");
  });

  test("she hears that a check asks, and that nobody has answered her", async () => {
    const at = await conversation();
    await at.ask(ASKS, [], ["fails", "answers"]);
    const [, check, again] = await at.over();
    for (const request of [check!, again!]) {
      const told = request.text.slice(request.text.lastIndexOf('"role":"user"'));
      expect(told).toContain("This check brings no new answer or approval");
      expect(told).toContain(NOTHING_TO_ADD);
      expect(told).not.toContain("left out part");
    }
    expect(check!.text).toContain("The check can be wrong");
  });

  test("once they have answered, another try does not say that nobody did", async () => {
    const at = await conversation();
    await at.startCall();
    await at.ask(ASKS, [], [at.whileOwnerAdds("Yes, send it"), "fails", "answers"], "spoken");
    const again = (await at.over()).at(-1)!.text;
    const told = again.slice(again.lastIndexOf('"role":"user"'));
    expect(told).toContain("Your last attempt at this ended before it finished");
    expect(told).not.toContain("This check brings no new answer or approval");
  });

  test("a verdict on a reply is noted without its words", async () => {
    const noted: DiagnosticFields[] = [];
    onCleanup(
      addDiagnosticSink({
        record: (type, fields) => void (type === "judge.reply" && noted.push(fields)),
        protect() {},
      }),
    );
    const at = await conversation();
    await at.ask(ASKS, [], ["answers"]);
    await at.over();
    expect(noted).toEqual([{ session: "mac", task: expect.any(String), outcome: "partial" }]);
  });
});
