import { afterEach, expect, spyOn, test } from "bun:test";
import { useBrainDaemon } from "../apps/control/src/brain-driver-daemon.ts";
import { MAC, session as chatSession } from "../apps/control/src/chat-lane-fixture.ts";
import { scriptedExplorers, inventedRecords } from "../apps/control/src/explorers-fixture.ts";
import { adviceWorld } from "./look-before-advice-scenes.ts";
import { stoppedClock } from "../packages/test-support/src/clock.ts";
import { until } from "../packages/test-support/src/index.ts";
import {
  createReader,
  RehearsalLine,
  type Reader,
  type Reply,
  type Role,
} from "./voice-rehearsal.ts";

type Event = {
  type: string;
  delta?: string;
  client_event_id?: string;
  delegation?: { id: string };
};
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

/** The line without a browser. `connect` opens a session as the daemon or the partner would. */
async function openLine(read: Reader) {
  const exposed: Record<string, (...args: string[]) => unknown> = {};
  const page: string[] = [];
  const line = await RehearsalLine.on(
    {
      evaluate: (async (script: string) => {
        page.push(script);
        return script.startsWith("window.answer") ? "answer" : undefined;
      }) as never,
      exposeFunction: (async (name: string, run: (...args: string[]) => unknown) => {
        exposed[name] = run;
      }) as never,
      goto: async () => null,
    },
    read,
    async () => undefined,
  );
  closers.push(() => line.close());

  const connect = async (role: Role, instructions = "", idle_timeout_s?: number) => {
    const response = await fetch(`${line.url(role)}/v1/live/sessions`, {
      method: "POST",
      body: JSON.stringify({
        session: { instructions, idle_timeout_s },
        transport: { sdp: "offer" },
      }),
    });
    const { session } = (await response.json()) as { session: { id: string } };
    const events: Event[] = [];
    const socket = new WebSocket(
      `${line.url(role).replace("http", "ws")}/v1/live/sessions/${session.id}/attach`,
    );
    socket.addEventListener("message", ({ data }) => events.push(JSON.parse(String(data))));
    closers.push(() => socket.close());
    await new Promise((open) => socket.addEventListener("open", open));
    return {
      events,
      send: (event: object) => socket.send(JSON.stringify(event)),
      pickUp: () => exposed.opened!(session.id),
      said: () =>
        events
          .filter(({ type }) => type === "session.output_transcript.delta")
          .map(({ delta }) => delta)
          .join(""),
      seen: async (type: string) => {
        while (!events.some((event) => event.type === type)) await Bun.sleep(10);
        return events.find((event) => event.type === type)!;
      },
    };
  };
  return { line, connect, page };
}

const says = (say: string, hand_over = false): Reply => ({ say, hand_over });
/** Time in which a side that has something more to say would say it. */
const settled = () => Bun.sleep(900);
/** A side says this, and then no more. */
async function saysOnly(side: { said: () => string }, text: string) {
  await until(() => side.said() === text, `"${text}"`);
  await settled();
  expect(side.said()).toBe(text);
}

useBrainDaemon();
for (const enabled of [false, true])
  test(`unasked help on a rehearsal line, readers ${enabled ? "on" : "off"}`, async () => {
    const { mail, files, scenes } = adviceWorld("en");
    const waiting = Promise.withResolvers<void>();
    const explorers = scriptedExplorers(async (tools, index) => {
      if (index === 2) await waiting.promise;
      return JSON.stringify(
        await tools.invoke(index === 1 ? "mail" : "phone", {}, { toolCallId: crypto.randomUUID() }),
      );
    });
    const { work, realtime, begin } = await chatSession({
      explorers,
      backgroundChecksEnabled: enabled,
      ownerConnections: () => [
        inventedRecords({ mail: mail.map((m) => m.body), phone: files.map((f) => f.path) }),
      ],
    });
    const { hangUp } = await begin();
    const heard: string[] = [];
    const { line, connect } = await openLine(async (_, history) => {
      if (!history.some((item) => item.role === "user")) return says("");
      heard.push(history.map((item) => item.content).join("\n"));
      return says("Okay.");
    });
    const assistant = await connect("assistant");
    realtime.addBackground = ({ brief }) =>
      assistant.send({ type: "session.thinking.append", content: brief });
    assistant.pickUp();
    await settled();
    await line.callerSays(scenes.find((scene) => scene.id === "museum")!.asks);
    const started = performance.now();
    const words = assistant.events
      .filter((e) => e.type === "session.input_transcript.delta")
      .map((e) => e.delta)
      .join("");
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: "rtc_mac",
      providerCallId: crypto.randomUUID(),
      name: "prepare_context",
      instruction: words,
    });
    await assistant.seen("session.output_transcript.delta");
    console.log(
      `Rehearsal line, readers ${enabled ? "on" : "off"}, first words ${Math.round(performance.now() - started)} ms`,
    );
    expect(heard[0]).toContain("Tide Museum");
    expect(heard[0]!.includes("Entry between 11:30")).toBe(enabled);
    expect(heard[0]).not.toContain("TM-20417.pdf");
    waiting.resolve();
    if (enabled) {
      await until(
        () => assistant.events.filter((e) => e.type === "session.thinking.appended").length === 2,
      );
      await line.callerSays("And my phone?");
      await until(() => heard.length === 2);
      expect(heard[1]).toContain("TM-20417.pdf");
    }
    await hangUp();
  });
test("she hears a scripted caller, answers, and hands the request over", async () => {
  const { line, connect } = await openLine(async (_, history) =>
    history.at(-1)?.role === "user" ? says("On it.", true) : says(""),
  );
  const assistant = await connect("assistant");
  assistant.pickUp();
  await line.callerSays("Check the build");
  await assistant.seen("session.delegation.created");
  await saysOnly(assistant, "On it.");
  const heard = assistant.events.filter(({ type }) => type === "session.input_transcript.delta");
  expect(heard.map(({ delta }) => delta).join("")).toBe("Check the build");
});

test("an answer is dropped when the other side spoke while it was being thought up", async () => {
  const asked = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  let reads = 0;
  const { line, connect } = await openLine(async (_, history) => {
    if (++reads === 1) {
      asked.resolve();
      await first.promise;
      return says("Stale");
    }
    return says(history.some(({ content }) => content === "Wait") ? "Fresh" : "");
  });
  const assistant = await connect("assistant");
  assistant.pickUp();
  await asked.promise;
  await line.callerSays("Wait");
  first.resolve();
  await saysOnly(assistant, "Fresh");
});

test("a silent note informs her without making her speak, and a commentary makes her speak", async () => {
  const { connect } = await openLine(async (_, history) =>
    says(history.at(-1)?.content.includes("The build passed") ? "It passed." : ""),
  );
  const assistant = await connect("assistant");
  assistant.pickUp();
  await settled();
  assistant.send({ type: "session.thinking.append", event_id: "a", content: "The build passed" });
  expect((await assistant.seen("session.thinking.appended")).client_event_id).toBe("a");
  await settled();
  expect(assistant.said()).toBe("");
  assistant.send({ type: "session.commentary.append", event_id: "b", content: "The build passed" });
  await assistant.seen("session.output_transcript.delta");
});

test("what comes in while the other side is speaking stands after their words, in its order", async () => {
  let read: string[] = [];
  const { line, connect } = await openLine(async (_, history) => {
    read = history.map(({ content }) => content);
    return says("");
  });
  const assistant = await connect("assistant");
  assistant.pickUp();
  await settled();
  const words = line.callerSays("I am off to the harbour now");
  await assistant.seen("session.input_transcript.delta");
  assistant.send({ type: "session.thinking.append", content: "Ilse wrote" });
  assistant.send({ type: "session.commentary.append", content: "The key is under the pot" });
  await assistant.seen("session.commentary.appended");
  await words;
  await until(() => read.length > 0);
  expect(read).toEqual([
    "I am off to the harbour now",
    expect.stringContaining("Ilse wrote"),
    expect.stringContaining("The key is under the pot"),
  ]);
});

test("both sides hear each other, and a muted caller is not heard", async () => {
  const { line, connect } = await openLine(async (instructions, history) => {
    if (instructions.startsWith("caller"))
      return says(history.at(-1)?.content === "Hello." ? "[laughs] Hi." : "");
    return says(history.length ? "" : "Hello.");
  });
  const assistant = await connect("assistant");
  const caller = await connect("caller", "caller");
  caller.pickUp();
  assistant.pickUp();
  const heard = await assistant.seen("session.input_transcript.delta");
  // The other side hears a laugh. It does not read its name.
  expect(heard.delta).toBe("Hi.");
  line.callerMuted = true;
  await until(() => caller.said() === "[laughs] Hi.");
  caller.send({ type: "session.commentary.append", content: "Hello." });
  await settled();
  expect(caller.said()).toBe("[laughs] Hi.");
});

test("a hold cuts a sentence, and no more of it reaches the other side", async () => {
  const toHer: string[] = [];
  const { line, connect } = await openLine(async (instructions, history) => {
    const last = history.at(-1)!;
    if (instructions.startsWith("caller"))
      return says(last.content === "Tomorrow?" ? "From nine thirty until one." : "");
    if (last.role === "user") toHer.push(last.content);
    return says(last.content.endsWith("Ask.") ? "Tomorrow?" : "");
  });
  // It is looked at once for each word: hers, and then two of theirs.
  let words = 0;
  Object.defineProperty(line, "onHold", { get: () => ++words > 3 });
  const assistant = await connect("assistant");
  const caller = await connect("caller", "caller");
  caller.pickUp();
  assistant.pickUp();
  assistant.send({ type: "session.commentary.append", content: "Ask." });
  await until(() => caller.said() === "From nine thirty until one.");
  await until(() => toHer.length > 0);
  expect(toHer).toEqual(["From nine"]);
});

test("a side that cannot answer ends the rehearsal instead of leaving a silence", async () => {
  const { line, connect } = await openLine(async () => {
    throw new Error("No credit");
  });
  const assistant = await connect("assistant");
  assistant.pickUp();
  await expect(line.failure).rejects.toThrow("No credit");
});

test("a web page cannot reach the line", async () => {
  const { line } = await openLine(async () => says(""));
  const response = await fetch(`${line.url("assistant")}/v1/live/sessions`, {
    method: "POST",
    headers: { origin: "https://example.com" },
    body: "{}",
  });
  expect(response.status).toBe(403);
});

test("a silenced line ends its sessions, asks for no more words and takes no new one", async () => {
  let reads = 0;
  const { line, connect } = await openLine(async () => {
    reads++;
    return says("");
  });
  const assistant = await connect("assistant");
  assistant.pickUp();
  await until(() => reads === 1);
  line.silence();
  await assistant.seen("session.closed");

  await line.callerSays("Still there?").catch(() => undefined);
  const again = await fetch(`${line.url("assistant")}/v1/live/sessions`, {
    method: "POST",
    body: JSON.stringify({ session: {}, transport: { sdp: "offer" } }),
  });
  expect(again.status).toBe(404);
  await settled();
  expect(reads).toBe(1);
});

test("a recited line replaces what the caller was about to say", async () => {
  const thinking = Promise.withResolvers<void>();
  const { line, connect } = await openLine(async (_, history) => {
    await thinking.promise;
    return says(history.length ? "" : "Something else.");
  });
  const caller = await connect("caller");
  caller.pickUp();
  await settled();
  await line.recite("Where are we eating?");
  thinking.resolve();
  await saysOnly(caller, "Where are we eating?");
});

test("a caller takes its turn when something happens on its side", async () => {
  const { line, connect } = await openLine(async (_, history) =>
    says(history.at(-1)?.content.includes("digits 2") ? "Connecting you." : ""),
  );
  const caller = await connect("caller");
  caller.pickUp();
  await settled();
  expect(caller.said()).toBe("");
  line.prompt("The assistant pressed the digits 2");
  await saysOnly(caller, "Connecting you.");
});

test("a reply without a message is asked for again once it is booked", async () => {
  const text = JSON.stringify(says("Hello."));
  const outputs = [[], [{ content: [{ type: "output_text", text }] }]];
  const usage = { input_tokens: 1_000, output_tokens: 100 };
  const purse = { usd: 0 };
  const booked: number[] = [];
  const fetching = spyOn(globalThis, "fetch").mockImplementation((async () => {
    booked.push(purse.usd);
    return Response.json({ output: outputs.shift(), usage });
  }) as unknown as typeof fetch);
  closers.push(() => fetching.mockRestore());
  expect(await createReader("key", undefined, purse).read("", [])).toEqual(says("Hello."));
  expect(booked).toHaveLength(2);
  expect(booked[1]).toBeGreaterThan(0);
  expect(purse.usd).toBeCloseTo(2 * booked[1]!, 10);
});

test("an answer that broke off is counted at the most it could cost, limit or not", async () => {
  const fetching = spyOn(globalThis, "fetch").mockImplementation((async () => {
    throw new Error("The line dropped");
  }) as unknown as typeof fetch);
  closers.push(() => fetching.mockRestore());
  const reader = createReader("key");

  await expect(reader.read("", [])).rejects.toThrow("The line dropped");
  // Its 1,500 tokens of answer alone, on a model at $0.50 a million of them.
  expect(reader.spent.usd).toBeGreaterThan(0.00075);
});

test("a caller given a line while she is speaking says it once and then listens", async () => {
  const { line, connect } = await openLine(async (instructions, history) => {
    if (instructions.startsWith("assistant")) return says(history.length ? "" : "Lunch moved.");
    return says(history.at(-1)?.role === "assistant" ? "Never mind, I will look." : "");
  });
  const assistant = await connect("assistant", "assistant");
  const caller = await connect("caller", "caller");
  caller.pickUp();
  await settled();
  assistant.pickUp();
  await assistant.seen("session.output_transcript.delta");
  await line.recite("Where to?");
  await saysOnly(caller, "Where to?");
});

test("the page hears of what she was told before its channel opened", async () => {
  const { connect, page } = await openLine(async () => says(""));
  const assistant = await connect("assistant");
  const emitted = () => page.filter((script) => script.startsWith("window.emit"));
  assistant.send({ type: "session.thinking.append", content: "Lunch moved.", event_id: "early" });
  await assistant.seen("session.thinking.appended");
  expect(emitted()).toEqual([]);
  assistant.pickUp();
  const [started, appended] = emitted();
  expect(started).toContain("session.started");
  expect(appended).toContain("early");
});

test("the line stays awake while a handoff is open, and goes to standby once it is concluded", async () => {
  using clock = stoppedClock();
  const { line, connect } = await openLine(async (_, history) =>
    history.at(-1)?.role === "user" ? says("", true) : says(""),
  );
  const assistant = await connect("assistant", "", 12);
  const count = (type: string) => assistant.events.filter((event) => event.type === type).length;
  assistant.pickUp();
  await clock.through(line.callerSays("Check the build"));
  await clock.until(() => count("session.delegation.created"));
  const { id } = assistant.events.find(({ delegation }) => delegation)!.delegation!;
  await clock.pass(20_000);
  expect(count("session.paused")).toBe(0);

  // Neither a note about it nor something said meanwhile concludes it.
  const append = async (kind: string, delegation_id: string | null) => {
    const before = count(`session.${kind}.appended`);
    assistant.send({ type: `session.${kind}.append`, delegation_id, content: "Still building" });
    await clock.until(() => count(`session.${kind}.appended`) > before);
  };
  await append("thinking", id);
  await append("commentary", null);
  await clock.pass(20_000);
  expect(count("session.paused")).toBe(0);

  await append("commentary", id);
  await clock.pass(11_000);
  expect(count("session.paused")).toBe(0);
  await clock.pass(3_000);
  await clock.until(() => count("session.paused"));
});

test("what comes to a sleeping line is said only after the next words of the caller", async () => {
  using clock = stoppedClock();
  const { line, connect } = await openLine(async (_, history) =>
    says(history.some(({ content }) => content.includes("The build passed")) ? "It passed." : ""),
  );
  const assistant = await connect("assistant", "", 12);
  const has = (type: string) => assistant.events.some((event) => event.type === type);
  assistant.pickUp();
  await clock.until(() => has("session.started"));
  await clock.pass(14_000);
  await clock.until(() => has("session.paused"));

  const content = "The build passed";
  assistant.send({ type: "session.commentary.append", event_id: "a", content });
  await clock.until(() => has("session.commentary.appended"));
  await clock.pass(20_000);
  expect(has("session.resumed")).toBe(false);
  expect(assistant.said()).toBe("");

  await clock.through(line.callerSays("Anything new?"));
  await clock.until(() => assistant.said() === "It passed.");
  expect(has("session.resumed")).toBe(true);
});

test("a line that was given no time to go to standby never does", async () => {
  using clock = stoppedClock();
  const { connect } = await openLine(async () => says(""));
  const caller = await connect("caller");
  caller.pickUp();
  await clock.pass(60_000);
  caller.send({ type: "session.thinking.append", event_id: "a", content: "Still there" });
  await clock.until(() => caller.events.some(({ type }) => type.endsWith("thinking.appended")));
  expect(caller.events.some(({ type }) => type === "session.paused")).toBe(false);
});
