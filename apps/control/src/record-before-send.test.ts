/**
 * Nothing goes out unless the ledger has it first. Another task knows of it only from there once the
 * daemon was killed. These run the daemon with a loopback messenger and kill it.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { type Call, CARDS, startTypedWork, waitsAgain, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const mac = "mac";
const to = "+12025550101";
const text = "Noon works.";
const lanes = ["work", "chat"] as const;

const [spawn, writes] = write(text);
const sends: Call = [spawn, { ...writes, owner_asked: { messages: [{ to, text }] } }];
const adds: Call = [
  spawn,
  {
    task_name: "Entry",
    message: "Enter choir at one",
    plugins: ["messenger"],
    owner_asked: {
      actions: [
        {
          plugin: "messenger",
          tool: "add_entry",
          arguments: { text: "Enter choir at one" },
          worker_fills: [],
          destroys: false,
          pays: false,
        },
      ],
    },
  },
];

/** Asks for the same in one lane and, after a kill, in the other one. */
async function killedBetween(first: (typeof lanes)[number], asks: Call, words: string) {
  const lane = { isOn: first === "chat" };
  let verdict: "aligned" | "confirm" = "aligned";
  const work = await startTypedWork({ judgeAskedMessage: async () => verdict }, lane);
  const open = () => work.owner(mac, undefined, { ...CARDS, chatApprovalCards: 1 });
  type Owner = Awaited<ReturnType<typeof open>>;
  const ask = async (owner: Owner, id: string) => {
    work.follow([asks, waitsAgain]);
    owner.socket.send(task(mac, owner.socket.epoch, id, words));
    const ends = until(() => work.state(id) === "completed", `${id} to end`);
    await until(() => work.state(id));
    expect(work.ledger.taskDispatchForCommand(id)?.lane).toBe(lane.isOn ? "chat" : "work");
    const card = await Promise.race([owner.card(), ends.then(() => undefined)]);
    return { card, ends };
  };
  return {
    work,
    open,
    ask,
    fails: (how: "INSERT" | "UPDATE") =>
      work.ledger.database.run(
        `CREATE TEMP TRIGGER broken BEFORE ${how} ON main.approved_cards
         BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
      ),
    works: () => work.ledger.database.run("DROP TRIGGER broken"),
    /** The same request to the other lane of a new daemon, and what the card says that comes up. */
    async askAgain() {
      verdict = "confirm";
      lane.isOn = !lane.isOn;
      await work.kill();
      const owner = await open();
      const { card, ends } = await ask(owner, "again");
      if (card) owner.approve(card, "deny");
      await ends;
      return card?.reason;
    },
  };
}

test.each(
  lanes.flatMap((lane) => [
    [lane, "message", sends, `Tell ${to} that noon works.`, `send_message ${text}`] as const,
    [lane, "action", adds, "Put choir in at one.", "add_entry Enter choir at one"] as const,
  ]),
)(
  "without a record, the %s lane does not do an asked %s, not even after a yes",
  async (lane, _what, asks, words, done) => {
    const at = await killedBetween(lane, asks, words);
    const { notes } = at.work;
    const owner = await at.open();
    at.fails("INSERT");
    const { card, ends } = await at.ask(owner, "request");
    expect(notes).toEqual([]);
    expect(card?.reason).toContain("has to write this down before it is done");

    owner.approve(card!);
    await until(() => owner.socket.errors.length);
    expect(owner.socket.errors[0]).toContain("Nothing was done, and the card stays open.");
    expect(notes).toEqual([]);
    expect(at.work.state("request")).toBe("active");

    at.works();
    owner.approve(card!);
    await ends;
    expect(notes).toEqual([done]);

    expect(await at.askAgain()).toMatch(/has already been sent|has already been done before/u);
    expect(notes).toEqual([done]);
  },
);

test.each(lanes)(
  "a message of the %s lane whose outcome could not be kept may have been sent",
  async (lane) => {
    const at = await killedBetween(lane, sends, `Tell ${to} that noon works.`);
    const owner = await at.open();
    at.fails("UPDATE");
    const { card, ends } = await at.ask(owner, "request");
    expect(card).toBeUndefined();
    await ends;
    expect(at.work.notes).toEqual([`send_message ${text}`]);

    expect(await at.askAgain()).toContain("may already have been sent");
    expect(at.work.notes).toEqual([`send_message ${text}`]);
  },
);

test.each(["mac", "phone"] as const)(
  "a yes on the %s that also saves the address is not taken while that cannot be saved",
  async (device) => {
    const work = await startTypedWork({ judgeAskedMessage: async () => "aligned" });
    enrollPhone(work.ledger, "phone");
    const cards = {
      ...CARDS,
      conversationCards: 1,
      chatApprovalCards: 1,
      messageApprovalReasons: 1,
      chatRepeatWarnings: 1,
    };
    const owner = await work.owner(mac, undefined, cards);
    const { socket } = await work.owner("pocket", "phone", cards);
    const pocket = cardScreen(socket, "pocket", "android");
    work.follow([
      [spawn, { ...writes, owner_asked: { messages: [{ to: "Mum", text }] } }],
      waitsAgain,
    ]);
    owner.socket.send(task(mac, owner.socket.epoch, "request", "Tell Mum that noon works."));
    const card = await owner.card();
    expect(card.reason).toContain('this contact is remembered as "Mum".');

    const { database } = work.ledger;
    const kept = () =>
      ["approved_cards", "plugin_recipients", "command_receipts"].map((table) =>
        database.query(`SELECT count(*) AS rows FROM ${table}`).get(),
      );
    const before = kept();
    const says = async (count: number) => {
      if (device === "mac") {
        owner.approve(card);
        await until(() => owner.socket.errors.length === count || work.notes.length);
        return owner.socket.errors[count - 1];
      }
      const answer = pocket.approval(await pocket.sees(card.approvalId));
      pocket.elsewhere(answer);
      await pocket.reply(answer, count);
      return socket.errors[count - 1];
    };
    database.run(`CREATE TEMP TRIGGER broken BEFORE INSERT ON main.plugin_recipients
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    expect(await says(1)).toContain("Nothing was done, and the card stays open.");
    expect(kept()).toEqual(before);
    expect(work.notes).toEqual([]);

    database.run("DROP TRIGGER broken");
    expect(await says(2)).toBeUndefined();
    await until(() => work.state("request") === "completed");
    expect(work.notes).toEqual([`send_message ${text}`]);
    expect(work.ledger.plugins.knownRecipients.of("messenger", "mum")).toMatchObject([
      { address: expect.stringContaining("2025550101") },
    ]);
  },
);
