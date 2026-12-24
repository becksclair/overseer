import { afterEach, expect, spyOn, test } from "bun:test";
import type { CallerVoice } from "./voice-caller.ts";
import {
  createReader,
  RehearsalLine,
  type Reader,
  type Reply,
  type Role,
} from "./voice-rehearsal.ts";

type Event = { type: string; delta?: string; client_event_id?: string };
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

/** The line without a browser. `connect` opens a session as the daemon or the partner would. */
async function openLine(read: Reader, voice?: CallerVoice) {
  const exposed: Record<string, (...args: string[]) => unknown> = {};
  const line = await RehearsalLine.on(
    {
      evaluate: (async (script: string) =>
        script.startsWith("window.answer") ? "answer" : undefined) as never,
      exposeFunction: (async (name: string, run: (...args: string[]) => unknown) => {
        exposed[name] = run;
      }) as never,
      goto: async () => null,
    },
    read,
    async () => undefined,
    voice,
  );
  closers.push(() => line.close());

  const connect = async (role: Role, instructions = "") => {
    const response = await fetch(`${line.url(role)}/v1/live/sessions`, {
      method: "POST",
      body: JSON.stringify({ session: { instructions }, transport: { sdp: "offer" } }),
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
          .join("")
          .trim(),
      seen: async (type: string) => {
        while (!events.some((event) => event.type === type)) await Bun.sleep(10);
        return events.find((event) => event.type === type)!;
      },
    };
  };
  return { line, connect };
}

const says = (say: string, hand_over = false): Reply => ({ say, hand_over });
const settled = () => Bun.sleep(900);

test("she hears a scripted caller, answers, and hands the request over", async () => {
  const { line, connect } = await openLine(async (_, history) =>
    history.at(-1)?.role === "user" ? says("On it.", true) : says(""),
  );
  const assistant = await connect("assistant");
  assistant.pickUp();
  await line.callerSays("Check the build");
  await assistant.seen("session.delegation.created");
  await settled();
  expect(assistant.said()).toBe("On it.");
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
  await assistant.seen("session.output_transcript.delta");
  await settled();
  expect(assistant.said()).toBe("Fresh");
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
  const before = caller.said();
  caller.send({ type: "session.commentary.append", content: "Hello." });
  await settled();
  expect(caller.said()).toBe(before);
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

/** A line whose caller speaks on a live call. `overhear` is what the call's page reports. */
async function openVoicedLine(read: Reader, ms = 100) {
  const spoken: string[] = [];
  const opened = await openLine(read, {
    spent: { usd: 0 },
    sentences: (text) => [
      {
        text,
        clip: async () => {
          spoken.push(text);
          return { wav: new Uint8Array(4), ms };
        },
      },
    ],
  });
  const caller = await opened.connect("caller");
  const overhear = (words: string, audible: boolean) =>
    caller.send({ type: "line.other", words, audible });
  return { ...opened, caller, spoken, overhear };
}

test("a voiced caller waits until she has finished, and answers all of it", async () => {
  const { line, caller, overhear } = await openVoicedLine(async (_, history) =>
    says(history.at(-1)?.role === "user" ? `You said: ${history.at(-1)!.content}` : ""),
  );
  caller.pickUp();
  overhear("Lunch is ", true);
  overhear("at three.", true);
  await settled();
  expect(caller.said()).toBe("");
  overhear("", false);
  await settled();
  expect(caller.said()).toBe("You said: Lunch is at three.");
  expect(line.said.map(({ role }) => role)).toEqual(["assistant", "user"]);
});

test("a recited line replaces what the caller was about to say", async () => {
  const thinking = Promise.withResolvers<void>();
  const { line, caller, spoken, overhear } = await openVoicedLine(async (_, history) => {
    if (history.at(-1)?.role !== "user") return says("");
    await thinking.promise;
    return says("Something else.");
  });
  caller.pickUp();
  overhear("Hm.", true);
  overhear("", false);
  await settled();
  await line.recite("Where are we eating?");
  thinking.resolve();
  await settled();
  expect(caller.said()).toBe("Where are we eating?");
  expect(spoken).toContain("Where are we eating?");
});

test("a murmur while the caller speaks is heard and does not make her start again", async () => {
  let answers = 0;
  const { line, caller, overhear } = await openVoicedLine(async (_, history) => {
    if (history.at(-1)?.role === "user") answers++;
    return says("");
  }, 1_200);
  caller.pickUp();
  const reciting = line.recite("I cannot decide between these two");
  await caller.seen("session.output_transcript.delta");
  overhear("Mm.", true);
  overhear("", false);
  await reciting;
  await settled();
  expect(line.said.map(({ text }) => text)).toEqual(["I cannot decide between these two", "Mm."]);
  expect(answers).toBe(0);
});

test("a breath in the middle of her sentence does not hand the caller the floor", async () => {
  const { caller, overhear } = await openVoicedLine(async (_, history) =>
    says(history.at(-1)?.role === "user" ? "Right." : ""),
  );
  caller.pickUp();
  overhear("You have an hour until—", true);
  overhear("", false);
  await Bun.sleep(700);
  overhear(" until lunch.", true);
  await Bun.sleep(700);
  expect(caller.said()).toBe("");
  overhear("", false);
  await settled();
  expect(caller.said()).toBe("Right.");
});

const afterSilence = async (patient: boolean) => {
  const { line, caller } = await openVoicedLine(async (_, history) =>
    says(history.at(-1)?.content.includes("gone quiet") ? "Are you there?" : ""),
  );
  line.patient = patient;
  caller.pickUp();
  await Bun.sleep(7_500);
  return caller.said();
};

test("a caller goes on after a long silence, unless the scene needs it", async () => {
  const [chatting, holding] = await Promise.all([afterSilence(false), afterSilence(true)]);
  expect(chatting).toBe("Are you there?");
  expect(holding).toBe("");
});

test("a caller takes its turn when something happens on its side", async () => {
  const { line, caller } = await openVoicedLine(async (_, history) =>
    says(history.at(-1)?.content.includes("digits 2") ? "Connecting you." : ""),
  );
  line.patient = true;
  caller.pickUp();
  await settled();
  line.prompt("The assistant pressed the digits 2");
  await settled();
  expect(caller.said()).toBe("Connecting you.");
});

test("a reply without a message is asked for again", async () => {
  const text = JSON.stringify(says("Hello."));
  const outputs = [[], [{ content: [{ type: "output_text", text }] }]];
  const fetching = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({ output: outputs.shift() })) as unknown as typeof fetch);
  closers.push(() => fetching.mockRestore());
  expect(await createReader("key").read("", [])).toEqual(says("Hello."));
  expect(fetching).toHaveBeenCalledTimes(2);
});
