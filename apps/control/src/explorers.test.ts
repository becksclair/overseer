import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { count, MAC, session } from "./chat-lane-fixture.ts";
import { connectedReads } from "./connected-reads.ts";
import { inventedRecords, pairedReads, scriptedExplorers } from "./explorers-fixture.ts";
import { passage, streamSelections, sweepCatalog } from "./explorer-sweep.ts";
import { Explorers, type ExplorerRoute } from "./explorers.ts";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { legChanged } from "./leg-changes.ts";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { ownerFiles } from "./owner-reads.ts";
import { conversationHandle } from "./said-elsewhere.ts";

useBrainDaemon();

async function notes() {
  const vault = mkdtempSync(join(tmpdir(), "explorers-"));
  onCleanup(() => rmSync(vault, { recursive: true }));
  writeFileSync(join(vault, "Landing.md"), "Mina moved the pickup to Pelican stairs on Friday.");
  const read = await configureObsidianRead(vault, () => {}, {
    pathsJson: JSON.stringify(["Landing.md"]),
    onInvalid: () => {
      throw new Error("Missing Landing.md");
    },
  });
  onCleanup(() => read![Symbol.dispose]());
  return () => read;
}

test("a single sweep checks an old conversation and a note, then the next turn can reuse both", async () => {
  let look = true;
  const offered: string[] = [];
  const explorers = scriptedExplorers(
    ({ catalog }) => {
      offered.push(...Object.keys(catalog));
      return [
        ["peek_context", { pointerId: conversationHandle(), focus: "Mina" }],
        ["obsidian_read_note", { path: "Landing.md" }],
      ];
    },
    () => look,
  );
  const { ledger, owner, typed } = await session({ explorers, obsidianRead: await notes() });
  await owner();
  exchange(ledger, MAC, "Mina said West Jetty at noon.", "I promised to bring her blue bag.", {
    at: "2025-11-01T10:00:00Z",
  });
  const prompt = await typed(
    "Where am I meeting Mina, and what did you promise?",
    "Pelican stairs. Her blue bag.",
  );
  expect(prompt).toContain("blue bag");
  expect(prompt).toContain("West Jetty");
  expect(prompt).toContain("Pelican stairs");
  expect(offered).toContain("read_open_matters");
  for (const name of [
    "spawn_agent",
    "note_on_open_goal",
    "save_reminder",
    "write_file",
    "node_repl",
  ])
    expect(offered).not.toContain(name);
  look = false;
  const followup = await typed("Does that note give the day?", "Friday.");
  expect(count(followup, "Mina moved the pickup")).toBe(1);
  const { earlier } = JSON.parse(explorers.asked[1]!);
  expect(earlier).toContain("West Jetty");
  expect(earlier).toContain("blue bag");
  expect(earlier).toContain("Pelican stairs");
  legChanged(ledger.database, MAC, "rules");
  await typed("Hi!", "Hello.");
  expect(JSON.parse(explorers.asked[2]!)).not.toHaveProperty("earlier");
  expect(explorers.runs).toBe(1);
});

test("a question sent during an upload gets the file progress and the explorer findings together", async () => {
  const { owner } = await session({
    explorers: scriptedExplorers([["mail"]]),
    ownerConnections: () => [
      inventedRecords({ mail: ["Linden Theatre, balcony seats D6 and D7."] }),
    ],
  });
  const chat = await owner();
  const [first] = await chat.say("seats", "Can we see the stage from our seats?", [], [], {
    uploading: [{ taskId: "task-stage", files: ["balcony.mp4"], progress: "45%" }],
  });
  expect(first?.text).toContain("balcony.mp4");
  expect(first?.text).toContain("45%");
  expect(first?.text).toContain("balcony seats D6 and D7");
});

test("a new app contributes its read catalog and only the rows selected by the planner", async () => {
  const called: string[] = [];
  const offered: string[] = [];
  const explorers = scriptedExplorers(({ catalog }) => {
    offered.push(...Object.keys(catalog));
    return [
      ["harbour/boats/departures", { day: "Friday" }, { field: "sailings", any: ["Mina"] }],
      ["harbour/boats/book", {}],
    ];
  });
  const { typed } = await session({
    explorers,
    ownerConnections: (current) => [
      connectedReads(
        {
          listPlugins: async () =>
            [
              {
                name: "harbour",
                displayName: "Harbour",
                enabled: true,
                mcpServers: [{ name: "boats" }],
              },
            ] as never,
        },
        {
          listTools: async () => [
            {
              name: "departures",
              inputSchema: {
                type: "object",
                required: ["day"],
                properties: { day: { type: "string" } },
              },
              annotations: { readOnlyHint: true },
            },
            { name: "book", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
          ],
          callReadOnlyTool: async (_id, name, input) => {
            called.push(name);
            return {
              data: { sailings: ["MINA, ferry at noon", "North Island at two"], input },
              isError: false,
              text: "",
              durationMs: 0,
              trust: "untrusted",
            };
          },
        },
        current,
      ),
    ],
  });
  const prompt = await typed("When does Mina sail on Friday?", "Noon.");
  expect(offered).toContain("harbour/boats/departures");
  expect(offered).not.toContain("harbour/boats/book");
  expect(called).toEqual(["departures"]);
  expect(prompt).toContain("harbour/boats/departures");
  expect(prompt).toContain("Friday");
  expect(prompt).toContain("MINA, ferry at noon");
  expect(prompt).not.toContain("North Island at two");
  expect(prompt).toContain("omitted");
});

test("a missing catalog names its app without holding the other readers up", async () => {
  using clock = stoppedClock();
  const waiting = Promise.withResolvers<never>();
  const called = Promise.withResolvers<void>();
  const explorers = scriptedExplorers([["mail"]]);
  const { typed } = await session({
    explorers,
    ownerConnections: (current) => [
      inventedRecords({ mail: ["Mina sails on Friday"] }),
      connectedReads(
        {
          listPlugins: async () =>
            ["harbour", "flights"].map((name) => ({
              name,
              displayName: name,
              enabled: true,
              mcpServers: [{ name }],
            })) as never,
        },
        {
          listTools: async ({ plugin }) => {
            if (plugin === "flights") throw new Error("offline");
            called.resolve();
            return waiting.promise;
          },
          callReadOnlyTool: async () => {
            throw new Error("unexpected read");
          },
        },
        current,
      ),
    ],
  });
  const answer = typed("How will Mina travel?", "She sails.");
  await clock.through(called.promise);
  await clock.pass(1000);
  await clock.until(() => explorers.runs === 1);
  const prompt = await clock.through(answer);
  expect(prompt).toContain("Mina sails on Friday");
  expect(prompt).toContain("harbour: tool list still unavailable");
  expect(prompt).toContain("flights/flights: The app server could not be reached.");
});

test("large findings show the matching passage, its extent and how to get the rest", async () => {
  const records = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
      "archive" + i,
      ["later ".repeat(600) + " Pelican stairs " + "earlier ".repeat(400)],
    ]),
  );
  const explorers = scriptedExplorers(Object.keys(records).map((name) => [name]));
  const { typed } = await session({
    explorers,
    ownerConnections: () => [inventedRecords(records)],
  });
  const answer = await typed("Who's at Pelican stairs?", "Mina.");
  const block =
    answer.match(
      /<untrusted_data_[a-f0-9]{32} source=\W+explorers\W+>(.*?)<\/untrusted_data_/su,
    )?.[1] ?? "";
  expect(count(block, "Pelican stairs")).toBe(6);
  expect(count(block, "repeat the read for the rest")).toBe(6);
  expect(block.length).toBeLessThan(19000);
});

for (const calendarMs of [2250, 2500])
  test(`two seconds of planning and a ${calendarMs} ms calendar put the theatre in the first prompt`, async () => {
    using clock = stoppedClock();
    const explorers = scriptedExplorers([]);
    const started: string[] = [];
    const planner = makeFakeBrainFactory(async () => {
      await Bun.sleep(2000);
      return JSON.stringify([["mail"], ["read_phone_calendar"]]);
    });
    explorers.brain = { createEphemeral: planner.createSubagent, discard: planner.discard };
    const { typed } = await session({
      explorers,
      ownerConnections: () => [
        inventedRecords({
          mail: async () => {
            started.push("mail");
            return "Ana suggests dinner at eight.";
          },
          read_phone_calendar: async () => {
            started.push("calendar");
            await Bun.sleep(calendarMs);
            return "Theatre at eight on Saturday";
          },
        }),
      ],
    });
    const answer = typed(
      "Ana asks me to dinner on Saturday evening. Should I say yes?",
      "You have the theatre.",
    );
    await clock.until(() => planner.created.length === 1);
    expect(started).toEqual(["calendar"]);
    await clock.skip(2000);
    await clock.pass(200);
    await clock.skip(calendarMs - 2200);
    const prompt = await clock.through(answer);
    expect(prompt).toContain("Ana suggests dinner at eight.");
    expect(prompt).toContain("Theatre at eight on Saturday");
    expect(started).toEqual(["calendar", "mail"]);
  });

for (const failed of [false, true])
  test(`a phone that just ${failed ? "failed" : "timed out"} is retried without holding the next reply`, async () => {
    using clock = stoppedClock();
    const reconnect = Promise.withResolvers<void>();
    const reads = pairedReads(async (i) => {
      if (i % 2) return "Mail " + i;
      if (i === 2 && failed) throw new Error("Offline");
      await reconnect.promise;
      return "Phone " + i;
    });
    const { typed, work } = await session(reads);
    const first = typed("Are the tickets here?", "They came by mail.");
    await clock.until(() => reads.started === 2);
    if (!failed) await clock.skip(5000);
    await clock.through(first);
    const second = typed("And the returns?", "They came too.");
    await clock.until(() => reads.started === 4);
    // Keep time stopped. The foreground must start without another timeout.
    await until(() => work.requests.length === 2);
    const prompt = await clock.through(second);
    expect(prompt).toContain("Mail 3");
    reconnect.resolve();
  });

test("after the wait the first reply has the evidence already read and the next gets the late finding", async () => {
  using clock = stoppedClock();
  const finish = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  let look = true;
  const reads = pairedReads(
    async (index) => {
      if (index === 1) return "Pelican stairs.";
      opened.resolve();
      await finish.promise;
      return "Note from Friday: meeting moved.";
    },
    () => look,
  );
  const { explorers } = reads;
  const { typed } = await session(reads);
  const first = typed("How will we find Mina?", "At the stairs.");
  await clock.through(opened.promise);
  await clock.skip(6000);
  const partial = await clock.through(first);
  expect(partial).toMatch(
    /<untrusted_data_[a-f0-9]{32} source=\W+explorers\W+>.*Pelican stairs.*<\/untrusted_data_/u,
  );
  expect(partial).toMatch(/Some reads are still under way.*?phone/su);
  expect(partial).not.toContain("Note from Friday:");
  finish.resolve();
  look = false;
  await clock.through(typed("Did she move it?", "Yes."));
  expect(explorers.asked[1]).toContain("Note from Friday:");
});

for (const enabled of [false, true])
  test(`small talk, background checks ${enabled ? "on" : "off"}`, async () => {
    const explorers = scriptedExplorers([], () => false);
    const { typed, owner, ledger } = await session({ explorers, backgroundChecksEnabled: enabled });
    await owner();
    const start = Date.now();
    await typed("Hi there!", "Hi!");
    const first = ledger.replay(MAC, 0).events.find((event) => event.type === "AssistantTurnFinal");
    expect(first).toBeDefined();
    console.log(
      `Greeting, checks ${enabled ? "on" : "off"}, first words ${Date.parse(first!.createdAt) - start} ms`,
    );
    if (enabled) expect(explorers.asked[0]).toContain("Hi there!");
    expect(explorers.runs).toBe(0);
  });

const voice = {
  voiceSessionId: MAC,
  providerSessionId: `rtc_${MAC}`,
  instruction: "Where do I meet Mina?",
};

for (const prepared of [true, false])
  test(`call work starts while readers run and shares their findings (prepared: ${prepared})`, async () => {
    using clock = stoppedClock();
    const finish = Promise.withResolvers<void>();
    const reads = pairedReads(async () => {
      await finish.promise;
      return "Pelican stairs.";
    });
    const { explorers } = reads;
    const { begin, work, realtime, runtime } = await session(reads);
    const { hangUp } = await clock.through(begin());
    if (prepared) {
      await runtime.handleOpenAiFunctionCall({
        ...voice,
        name: "prepare_context",
        providerCallId: "lookup",
      });
      await clock.until(() => reads.started === 2);
    }
    work.follow([{ says: "I'll look." }]);
    const start = Date.now();
    const delegated = runtime.handleOpenAiFunctionCall({
      ...voice,
      name: "delegate_to_operator",
      providerCallId: "handoff",
      ...(prepared && { endsLook: "lookup" }),
    });
    await until(() => work.requests.length > 0);
    expect(Date.now() - start).toBeLessThan(6000);
    expect(explorers.asked).toHaveLength(prepared ? 0 : 1);
    finish.resolve();
    await clock.through(delegated);
    await clock.until(() => realtime.backgrounds.some((b) => b.brief.includes("Pelican stairs")));
    expect(
      realtime.backgrounds.find((b) => b.brief.includes("Pelican stairs"))!.trust,
    ).toBeUndefined();
    await clock.through(hangUp());
    expect(reads.explorers.runs).toBe(1);
  });

test("six spoken turns run one sweep at a time, keeping only the newest waiting", async () => {
  const finish = Promise.withResolvers<void>();
  const reads = pairedReads(async (index) => {
    if (index <= 2) await finish.promise;
    return `Landing ${index}`;
  });
  const { begin, runtime, realtime } = await session(reads);
  const { hangUp } = await begin();
  for (let i = 1; i <= 6; i++) {
    await runtime.handleOpenAiFunctionCall({
      ...voice,
      name: "prepare_context",
      providerCallId: String(i),
      instruction: `Mina changed her arrival to ${i}.`,
    });
    if (i === 1) await until(() => reads.started === 2);
  }
  expect(reads.explorers.runs).toBe(1);
  finish.resolve();
  await until(() => realtime.backgrounds.some((b) => b.brief.includes("Landing 4")));
  expect(reads.explorers.runs).toBe(2);
  await hangUp();
});

test("three remarks send one short dated finding to the voice for unchanged records", async () => {
  using clock = stoppedClock();
  const reads = pairedReads(async () => "Pelican stairs. " + "background ".repeat(1700));
  const { begin, runtime, realtime } = await session(reads);
  const { hangUp } = await clock.through(begin());
  for (let i = 1; i <= 3; i++) {
    await runtime.handleOpenAiFunctionCall({
      ...voice,
      name: "prepare_context",
      providerCallId: String(i),
      instruction: "What about Mina on day " + i + "?",
    });
    await clock.until(() => reads.explorers.runs === i);
    await clock.pass(1000);
  }
  await clock.until(() => realtime.backgrounds.some((b) => b.brief.includes("Pelican stairs")));
  expect(reads.explorers.summaries).toHaveLength(3);
  const heard = realtime.backgrounds.map((b) => b.brief).join(" ");
  expect(count(heard, "mail on Friday")).toBe(1);
  expect(heard).not.toContain("background background");
  expect(heard).not.toContain('"args"');
  await clock.through(hangUp());
});

test("a negative handoff decision leaves the newest useful remark waiting on the call", async () => {
  using clock = stoppedClock();
  const finish = Promise.withResolvers<void>();
  const reads = pairedReads(
    async (index) => {
      if (index <= 2) await finish.promise;
      return index <= 2 ? "At the jetty." : "Take the ferry.";
    },
    () => false,
  );
  const { begin, runtime, work, realtime } = await session(reads);
  const { hangUp } = await clock.through(begin());
  const prepare = (instruction: string) =>
    runtime.handleOpenAiFunctionCall({
      ...voice,
      name: "prepare_context",
      providerCallId: crypto.randomUUID(),
      instruction,
    });
  await prepare("Where is Mina?");
  await clock.until(() => reads.started === 2);
  await prepare("How do we get there?");
  work.follow([{ says: "Done." }]);
  await clock.through(
    runtime.handleOpenAiFunctionCall({
      ...voice,
      name: "delegate_to_operator",
      providerCallId: "timer",
      instruction: "Set a timer for five minutes.",
    }),
  );
  await clock.until(() => work.requests.length > 0);
  expect(reads.explorers.asked).toHaveLength(1);
  finish.resolve();
  await clock.until(() => realtime.backgrounds.some((b) => b.brief.includes("jetty")));
  await clock.pass(1);
  expect(reads.explorers.runs).toBe(2);
  expect(realtime.backgrounds.some((b) => b.brief.includes("ferry"))).toBe(true);
  await clock.through(hangUp());
});

test("a new written question starts its own reads while a previous search is still running", async () => {
  using clock = stoppedClock();
  const dentist = Promise.withResolvers<void>();
  const reads = pairedReads(async (index) => {
    if (index <= 2) await dentist.promise;
    return index <= 2 ? "Friday at nine." : "Museum tickets in Downloads.";
  });
  const { typed } = await session(reads);
  const first = typed("Dentist on Friday", "Got it.");
  await clock.until(() => reads.started === 2);
  await clock.skip(6000);
  await clock.through(first);
  const second = typed("And tomorrow I'm off to the museum", "See you tomorrow.");
  await clock.until(() => reads.explorers.asked.length === 2);
  await clock.skip(6000);
  const prompt = await clock.through(second);
  dentist.resolve();
  expect(prompt).toContain("Museum tickets in Downloads.");
});

test("the next question gets the tickets, including a late arrival, while its own readers work", async () => {
  using clock = stoppedClock();
  const late = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  const reads = pairedReads(async (index) => {
    if (index === 2) await late.promise;
    if (index > 2) await next.promise;
    return index === 1
      ? "Entry passes TM-20417"
      : index === 2
        ? "Last entry 11:30"
        : "Take the ferry.";
  });
  const { typed, ledger } = await session(reads);
  const visit = typed("I'm off to the museum tomorrow", "Enjoy it.");
  await clock.until(() => reads.started === 2);
  await clock.skip(6000);
  expect(await clock.through(visit)).toContain("TM-20417");
  const second = typed("What time should I leave?", "Before eleven.");
  await clock.until(() => reads.explorers.asked.length === 2);
  expect(reads.explorers.asked[1]).toContain("TM-20417");
  legChanged(ledger.database, "another-session", "rules");
  late.resolve();
  await clock.until(() => reads.started === 4);
  await clock.skip(6000);
  const prompt = await clock.through(second);
  expect(count(prompt, "TM-20417")).toBe(1);
  expect(prompt).toContain("Last entry 11:30");
  expect(prompt).toContain("Some reads are still under way");
  next.resolve();
});

test("no matching record, a failed read and an ungrounded guess stay distinct", async () => {
  const explorers = scriptedExplorers([
    ["obsidian_find_notes", { query: "Barque Observatory" }],
    ["obsidian_read_note", { path: "Barque.md" }],
    "Nothing anywhere.",
  ]);
  const { typed } = await session({ explorers, obsidianRead: await notes() });
  const prompt = await typed(
    "Are the observatory passes here?",
    "I couldn't find them in the notes.",
  );
  expect(prompt).not.toContain("Nothing anywhere.");
  expect(prompt).toContain("unavailable");
  expect(prompt).toContain("configured-paths");
  expect(prompt).toMatch(/paths\W+:\[\]/u);
  expect(prompt).toContain("Barque Observatory");
  expect(prompt).toContain("obsidian");
});

test("a 1.5 second decision still puts both ticket reads in the first prompt, once", async () => {
  using clock = stoppedClock();
  const reads = pairedReads(async (i) => {
    if (i === 1) return "Museum order TM-228";
    await Bun.sleep(2500);
    return "TM-228.pdf in Downloads";
  });
  reads.explorers.judge = async () => {
    await Bun.sleep(1500);
    return true;
  };
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  startSession(ledger, MAC);
  const explorers = new Explorers(
    ledger,
    reads.explorers,
    () => reads.ownerConnections()[0]!,
    (error) => {
      throw error;
    },
  );
  onCleanup(() => explorers.close());
  const turn = explorers.start({
    sessionId: MAC,
    lane: "chat",
    words: "We're going to the museum tomorrow.",
    sources: [],
    current: () => true,
  });
  // Take the first prompt as soon as the wait ends, even if operator setup
  // would otherwise give a slow decision extra time on this machine.
  const prompt = turn.wait!.then(() => turn.read()?.text ?? "");
  const first = await clock.over(prompt);
  expect(count(first, "Museum order TM-228")).toBe(1);
  expect(count(first, "TM-228.pdf in Downloads")).toBe(1);
  expect(reads.started).toBe(2);
});

test("a slow decision cannot hold small talk for the full reading time", async () => {
  using clock = stoppedClock();
  const verdict = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  const explorers = scriptedExplorers([]);
  explorers.judge = async () => {
    started.resolve();
    return verdict.promise;
  };
  const { typed } = await session({ explorers });
  const first = typed("Morning!", "Morning.");
  await clock.through(started.promise);
  const began = Date.now();
  await clock.skip(3000);
  await clock.through(first);
  expect(Date.now() - began).toBeLessThan(5000);
  verdict.resolve(false);
  expect(explorers.runs).toBe(0);
});

for (const late of ["phone", "judgment", "call work"]) {
  test(`late ${late} reaches the next model step of this request`, async () => {
    using clock = stoppedClock();
    const release = Promise.withResolvers<void>();
    const reads = pairedReads(async (i) => {
      if (i === 2) await release.promise;
      return i === 1 ? "Tickets TM-228" : "East door at 10:15";
    });
    const deciding = Promise.withResolvers<void>();
    if (late === "judgment")
      reads.explorers.judge = async () => {
        deciding.resolve();
        await release.promise;
        return true;
      };
    const { typed, onCall, work } = await session(reads);
    const finishStep = work.keepBusy();
    const ask = late === "call work" ? onCall : typed;
    const turn = ask("Where do we go for the exhibition?", "East door.", [
      ["list_reminders"],
      ["read_open_matters"],
    ]);
    if (late === "judgment") {
      await clock.through(deciding.promise);
      await clock.skip(3200);
    } else if (late === "phone") {
      await clock.until(() => reads.explorers.runs === 1);
      await clock.skip(5000);
    }
    await clock.until(() => work.requests.length === 1);
    expect(work.requests[0]!.text).not.toContain("East door at 10:15");
    if (late === "phone") expect(work.requests[0]!.text).toContain("Tickets TM-228");
    release.resolve();
    await clock.until(() => reads.explorers.runs === 1 && reads.started === 2);
    await clock.pass(1);
    finishStep();
    const final = await clock.through(turn);
    expect(work.requests[1]!.text).toContain("East door at 10:15");
    expect(count(final, "Tickets TM-228")).toBe(1);
    expect(count(final, "East door at 10:15")).toBe(1);
  });
}

test("small records keep the changed date and a follow-up gets the rest of a long record", async () => {
  const records: Record<string, string[]> = {
    tickets: [
      "Elm Hall, 6 January. " + "Terms of sale. ".repeat(110) + "Moved to Wednesday 13 January.",
    ],
    schedule: ["Old Pier ".repeat(430) + "Theatre next Saturday."],
    notes: ["Doors open at 7. " + "Details ".repeat(4000) + "Use the south entrance."],
    ...Object.fromEntries(Array.from({ length: 11 }, (_, i) => ["list" + i, ["No entries."]])),
  };
  let look = true;
  let plan: unknown[] = Object.keys(records).map((key) => [key]);
  const explorers = scriptedExplorers(
    () => plan,
    () => look,
  );
  const { typed } = await session({
    explorers,
    ownerConnections: () => [inventedRecords(records)],
  });
  const answer = await typed("Elm Hall, when do the doors open?", "Seven.");
  expect(answer).toContain("Moved to Wednesday 13 January");
  expect(answer).toContain("Theatre next Saturday");
  expect(answer).not.toContain("Use the south entrance.");
  expect(answer).toContain("repeat the read for the rest");
  look = false;
  const unrelated = await typed("Good morning!", "Morning!");
  expect(unrelated).not.toContain("Use the south entrance.");
  look = true;
  plan = ["more:1"];
  const follow = await typed("And which entrance?", "South.");
  expect(JSON.parse(explorers.plans[1]!).earlier).toContain("more:1");
  expect(follow).toContain("Use the south entrance.");
  expect(count(follow, "Moved to Wednesday 13 January")).toBe(1);
});

for (const fails of [false, true])
  test(`one mail answers two spoken questions, summary failure: ${fails}`, async () => {
    using clock = stoppedClock();
    const heard: string[][] = [];
    const answers = ["Flight mail, 7 May: Arrival 16:00", "Flight mail, 7 May: Dune Hotel"];
    const explorers = scriptedExplorers(
      [["mail"], ["offline"]],
      () => true,
      ({ heard: already }) => {
        heard.push(already);
        return fails ? "" : answers[heard.length - 1]!;
      },
    );
    const { begin, runtime, realtime } = await session({
      explorers,
      ownerConnections: () => [
        inventedRecords({
          mail: ["Arrival 16:00. Dune Hotel."],
          offline: async () => {
            throw new Error("Offline");
          },
        }),
      ],
    });
    const { hangUp } = await clock.through(begin());
    const ask = async (instruction: string) =>
      runtime.handleOpenAiFunctionCall({
        ...voice,
        name: "prepare_context",
        providerCallId: crypto.randomUUID(),
        instruction,
      });
    const told = () => realtime.backgrounds.map((b) => b.brief).join(" ");
    await ask("What time does Lina arrive?");
    await clock.until(() => told().includes("Arrival 16:00"));
    expect(told()).toContain("offline");
    if (!fails) {
      await ask("And which hotel?");
      await clock.until(() => told().includes("Dune Hotel"));
      expect(heard[1]).toContain(answers[0]!);
    } else {
      expect(told()).toContain("summary unavailable");
      expect(told()).toContain("Dune Hotel");
    }
    expect(count(told(), "Arrival 16:00")).toBe(1);
    await clock.through(hangUp());
  });

test("observation time does not repeat unchanged calendar events", async () => {
  let n = 0;
  const explorers = scriptedExplorers([["calendar"]]);
  const { typed } = await session({
    explorers,
    ownerConnections: () => [
      {
        ...inventedRecords({ calendar: [] }),
        invoke: async () => ({
          kind: "untrusted",
          source: "phone_calendar",
          data: {
            readings: [
              {
                observedAt: new Date(++n * 1000).toISOString(),
                ageSeconds: n,
                events: [{ title: n > 2 ? "New studio" : "Lime studio" }],
              },
            ],
          },
        }),
      },
    ],
  });
  await typed("Where is the rehearsal?", "Lime.");
  expect(count(await typed("Which studio?", "Lime."), "Lime studio")).toBe(1);
  expect(await typed("What changed?", "New.")).toContain("New studio");
});

test("a computer search with just a term supplies the file reader's starting directory", async () => {
  const binding = inventedRecords({ find_files: [] });
  const { plan } = await sweepCatalog(binding, new AbortController().signal, "fixture");
  const [home, chosen] = plan(
    JSON.stringify([
      [1, { text: "Elm Hall" }],
      [1, { text: "Elm Hall", folder: "~/Plays" }],
    ]),
  );
  expect(home?.args).toEqual({ text: "Elm Hall", folder: "~/" });
  expect(chosen?.args.folder).toBe("~/Plays");
});

test("an explorer stops a stuck PDF reader at two seconds and returns the partial search", async () => {
  using clock = stoppedClock();
  const folder = mkdtempSync(join(tmpdir(), "explorer-disk-"));
  onCleanup(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "1.txt"), "Linden, balcony seats D6 and D7.");
  writeFileSync(join(folder, "2.pdf"), "%PDF-1.4");
  writeFileSync(join(folder, "3.txt"), "Linden, beyond the blocked file.");

  // Substitute a real process that never answers for the host's PDF extractor.
  const started = Promise.withResolvers<childProcess.ChildProcess>();
  const run = childProcess.execFile;
  const pdf = spyOn(childProcess, "execFile").mockImplementation(((
    _file,
    _args,
    options: childProcess.ExecFileOptionsWithStringEncoding,
    done: (error: childProcess.ExecException | null, stdout: string, stderr: string) => void,
  ) => {
    const child = run(
      process.execPath,
      ["--no-env-file", "-e", "setInterval(()=>{},10000)"],
      options,
      done,
    );
    started.resolve(child);
    return child;
  }) as typeof run);
  onCleanup(() => pdf.mockRestore());
  const { typed } = await session({
    explorers: scriptedExplorers([["find_files", { folder, text: "Linden" }]]),
    withLedger: (ledger) => ({ ownerConnections: (current) => [ownerFiles(current, ledger)] }),
  });
  const reply = typed("What does my Linden receipt say?", "D6 and D7.");
  const child = await clock.through(started.promise);
  try {
    await clock.skip(2000);
    expect(child.killed).toBe(true);
    await until(() => child.signalCode);
    // Hold time here. There is no second wait for the full five seconds.
    const prompt = await reply;
    expect(prompt).toContain("balcony seats D6 and D7");
    expect(prompt).toContain("It took too long.");
    expect(prompt).toMatch(/incomplete\W+true/u);
    expect(prompt).not.toContain("beyond the blocked file");
  } finally {
    if (!child.killed) child.kill();
  }
});

test("reading the same mail again after another question fills in the missing part", async () => {
  let read = "mail";
  const explorers = scriptedExplorers(() => [[read]]);
  const { typed } = await session({
    explorers,
    ownerConnections: () => [
      inventedRecords({
        mail: ["Lina arrives at 16:00. " + "Travel details. ".repeat(1700) + "Hotel Marigold."],
        rehearsal: ["Studio B, next Friday."],
      }),
    ],
  });
  const first = await typed("When does Lina arrive?", "At four.");
  expect(first).toContain("repeat the read for the rest");
  expect(first).not.toContain("Hotel Marigold");
  read = "rehearsal";
  const next = await typed("Where is the rehearsal?", "Studio B.");
  expect(next).toContain("Studio B, next Friday.");
  expect(next).not.toContain("Hotel Marigold");
  read = "mail";
  const last = await typed("And where is Lina staying?", "Hotel Marigold.");
  expect(JSON.parse(explorers.plans[2]!).earlier).not.toContain("more:");
  expect(count(last, "Hotel Marigold.")).toBe(1);
});

test("a stuck OS call cannot hold the sweep after the file search is aborted", async () => {
  using clock = stoppedClock();
  const started = Promise.withResolvers<AbortSignal>();
  const { typed } = await session({
    explorers: scriptedExplorers([["find_vault_notes", { text: "Linden" }]]),
    ownerConnections: () => [
      {
        ...inventedRecords({ find_vault_notes: [] }),
        invoke: async (_name, _args, { signal }) => {
          started.resolve(signal!);
          return new Promise<never>(() => {});
        },
      },
    ],
  });
  const reply = typed("Where did I save my Linden notes?", "I'll check.");
  const stop = await clock.through(started.promise);
  await clock.skip(2100);
  expect(stop.aborted).toBe(true);
  expect(await reply).toContain("Disk search incomplete");
});

test("a complete planner selection starts before the next comma, including escaped JSON", () => {
  const selected: unknown[] = [];
  const write = streamSelections((row) => selected.push(row));
  const first = [1, { query: 'pottery ], "class"' }];
  for (const c of "[12," + JSON.stringify(first)) write(c);
  expect(selected).toEqual([12, first]);
  write(',"more:2"]');
  expect(selected).toEqual([12, first, "more:2"]);
});

test("even a short explorer excerpt keeps the dated change with the old calendar answer", () => {
  const context = "user 2026-09-10 10:02: moved to Thursday. assistant 10:03: updated.";
  const body = JSON.stringify({
    results: [
      { entry: 1, later: [3], text: "Monday pottery " + "x".repeat(20000) },
      { entry: 2, text: "unrelated" },
      { entry: 3, text: context },
    ],
  });
  const result = passage("memory", body, "Monday pottery", 80, "memory_recall");
  expect(result).toContain("Monday pottery");
  expect(result).toContain(context);
  expect(result).not.toContain("unrelated");
});

test.each([true, false])(
  "late evidence is summarized only when the next answer has not used it (%s)",
  async (alreadySeen) => {
    using clock = stoppedClock();
    const release = Promise.withResolvers<void>();
    const reads = pairedReads(async (i) => {
      if (i === 2) await release.promise;
      return i === 1 ? "stubs" : "new door. " + "long record ".repeat(1000);
    });
    const ledger = new Ledger(":memory:");
    onCleanup(() => ledger.close());
    startSession(ledger, MAC);
    const explorers = new Explorers(
      ledger,
      reads.explorers,
      () => reads.ownerConnections()[0]!,
      (error) => {
        throw error;
      },
    );
    onCleanup(() => explorers.close());
    const turn = explorers.start({
      sessionId: MAC,
      lane: "chat",
      words: "Where?",
      sources: [],
      current: () => true,
    });
    await clock.over(turn.wait!);
    expect(turn.read()?.text).toContain("stubs");
    const offers: string[] = [];
    release.resolve();
    await clock.pass(1);
    if (alreadySeen) {
      const next = explorers.start(
        { sessionId: MAC, lane: "chat", words: "And?", sources: [], current: () => true },
        true,
      );
      expect(next.read()?.text).toContain("new door");
    }
    const done = turn.afterAnswer!(({ text }) => offers.push(text));
    await clock.over(done);
    if (alreadySeen) {
      expect(offers).toHaveLength(0);
      return;
    }
    expect(offers).toHaveLength(1);
    expect(offers[0]).not.toContain("long record");
    expect(offers[0]).toContain("new door");
    expect(offers[0]).not.toContain("stubs");
    expect(turn.update("nonce")).toBeUndefined();
  },
);

test("selection timing measures the head start and the final plan does not run the read again", async () => {
  const selected: DiagnosticFields[] = [];
  const done: DiagnosticFields[] = [];
  onCleanup(
    addDiagnosticSink({
      protect() {},
      record(type, fields) {
        if (type === "explorers.selected") selected.push(fields);
        if (type === "explorers.planned") done.push(fields);
      },
    }),
  );
  let delta: ((s: string) => void) | undefined;
  let reads = 0;
  const plan = makeFakeBrainFactory(async () => {
    delta?.('[["memory_recall",{}]');
    await until(() => reads === 1);
    return '[["memory_recall",{}]]';
  });
  const explorers: ExplorerRoute = scriptedExplorers([]);
  explorers.brain = {
    createEphemeral: (id, model, system, options) => {
      delta = options?.onTextDelta;
      return plan.createSubagent(id, model, system);
    },
    discard: plan.discard,
  };
  const { typed } = await session({
    explorers,
    ownerConnections: () => [
      inventedRecords({
        memory_recall: async () => {
          reads++;
          return "North gate";
        },
      }),
    ],
  });
  expect(await typed("Which gate did we choose?", "North.")).toContain("North gate");
  expect(reads).toBe(1);
  expect(selected).toEqual([
    expect.objectContaining({ tool: "memory_recall", via: "stream", plan: done[0]!.plan }),
  ]);
  expect(selected[0]!.ms as number).toBeLessThanOrEqual(done[0]!.ms as number);
});

test("the same context selection in a delta and the final reply has one handle", async () => {
  using clock = stoppedClock();
  const sweep = await sweepCatalog(
    inventedRecords({ peek_context: ["notes"] }),
    new AbortController().signal,
    MAC,
  );
  const reply = '[["peek_context","ferry"]]';
  const first = sweep.plan(reply)[0]!;
  await clock.skip(230);
  expect(sweep.plan(reply)[0]!.args).toEqual(first.args);
});

function memoryDiagnostics() {
  const events: { type: string; fields: DiagnosticFields }[] = [];
  onCleanup(
    addDiagnosticSink({
      protect() {},
      record(type, fields) {
        if (type === "memory.read" || type === "memory.delivered") events.push({ type, fields });
      },
    }),
  );
  return events;
}

function recallFixture(wait?: Promise<void>) {
  return {
    ...inventedRecords({ memory_recall: [] }),
    async invoke() {
      await wait;
      return {
        kind: "untrusted",
        source: "hindsight",
        data: { results: [{ text: "East door at 10:15" }] },
      };
    },
  };
}

test("a typed memory read is matched to the first prompt that received it", async () => {
  const events = memoryDiagnostics();
  const { typed } = await session({
    explorers: scriptedExplorers([["memory_recall", {}]]),
    ownerConnections: () => [recallFixture()],
  });
  const prompt = await typed("Where do we go?", "The east door.");
  expect(prompt).toContain("East door at 10:15");
  expect(events).toMatchObject([
    {
      type: "memory.read",
      fields: { kind: "explorer", channel: "chat", status: "found", count: 1 },
    },
    { type: "memory.delivered", fields: { via: "initial", request: events[0]?.fields.request } },
  ]);
  expect(JSON.stringify(events)).not.toContain("East door");
});

test("a memory found after admission is acknowledged at the next model step", async () => {
  using clock = stoppedClock();
  const release = Promise.withResolvers<void>();
  const events = memoryDiagnostics();
  const explorers = scriptedExplorers([["memory_recall", {}]]);
  const { typed, work } = await session({
    explorers,
    ownerConnections: () => [recallFixture(release.promise)],
  });
  const finish = work.keepBusy();
  const turn = typed("Where do we go?", "East door.", [["list_reminders"]]);
  await clock.until(() => explorers.runs === 1);
  await clock.skip(5000);
  await clock.until(() => work.requests.length === 1);
  expect(work.requests[0]!.text).not.toContain("East door at 10:15");
  release.resolve();
  await clock.pass(1);
  finish();
  expect(await clock.through(turn)).toContain("East door at 10:15");
  expect(events).toMatchObject([
    { type: "memory.read", fields: { channel: "chat", count: 1 } },
    { type: "memory.delivered", fields: { via: "update", request: events[0]?.fields.request } },
  ]);
});

test("an app event reading memory is not a delivery until the operator accepts the prompt", async () => {
  const events = memoryDiagnostics();
  const explorers = memoryExplorers();
  const turn = explorers.start({
    sessionId: MAC,
    eventId: "delivery",
    lane: "chat",
    words: "Museum",
    sources: [],
    current: () => true,
  });
  await turn.wait;
  expect(turn.read()?.text).toContain("East door at 10:15");
  expect(events).toMatchObject([{ type: "memory.read", fields: { channel: "event", count: 1 } }]);
  turn.accepted();
  expect(events[1]).toMatchObject({
    type: "memory.delivered",
    fields: { request: events[0]?.fields.request, via: "initial" },
  });
});

function memoryExplorers() {
  const ledger = new Ledger(":memory:");
  onCleanup(() => ledger.close());
  startSession(ledger, MAC);
  const explorers = new Explorers(
    ledger,
    scriptedExplorers([["memory_recall", {}]]),
    () => recallFixture(),
    (error) => {
      throw error;
    },
  );
  onCleanup(() => explorers.close());
  return explorers;
}

test("a work read first used by a later turn is credited once as reuse", async () => {
  const events = memoryDiagnostics();
  const explorers = memoryExplorers();
  const input = {
    sessionId: MAC,
    lane: "work" as const,
    words: "Museum",
    sources: [],
    current: () => true,
  };
  const skipped = explorers.start({ ...input });
  await skipped.wait;
  expect(skipped.read()?.text).toContain("East door at 10:15");
  const next = explorers.start({ ...input }, true);
  expect(next.read()?.text).toContain("East door at 10:15");
  next.accepted();
  skipped.accepted();
  expect(events).toMatchObject([
    { type: "memory.read", fields: { channel: "work", count: 1 } },
    { type: "memory.delivered", fields: { request: events[0]?.fields.request, via: "reuse" } },
  ]);
});
