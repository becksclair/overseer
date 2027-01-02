import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { scriptedExplorers } from "./explorers-fixture.ts";
import { legChanged } from "./leg-changes.ts";
import { exchange } from "./main-conversation-fixture.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { conversationHandle } from "./said-elsewhere.ts";

useBrainDaemon();

const call = () => ({ toolCallId: crypto.randomUUID() });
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

test("two readers work together on an old conversation and a note, then the next turn can reuse both", async () => {
  let look = true;
  const opened = Promise.withResolvers<void>();
  const offered: string[] = [];
  const explorers = scriptedExplorers(
    async (tools, index) => {
      offered.push(...tools.tools.map((t) => t.name));
      if (index === 1) {
        await opened.promise;
        return JSON.stringify(
          await tools.invoke(
            "peek_context",
            { pointerId: conversationHandle(), focus: "Mina" },
            call(),
          ),
        );
      }
      const note = await tools.invoke("obsidian_read_note", { path: "Landing.md" }, call());
      opened.resolve();
      return JSON.stringify(note);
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
  await typed("Does that note give the day?", "Friday.");
  const { earlier } = JSON.parse(explorers.asked[1]!);
  expect(earlier).toContain("West Jetty");
  expect(earlier).toContain("blue bag");
  expect(earlier).toContain("Pelican stairs");
  legChanged(ledger.database, MAC, "rules");
  await typed("Hi!", "Hello.");
  expect(JSON.parse(explorers.asked[2]!)).not.toHaveProperty("earlier");
  expect(explorers.runs).toBe(2);
});

test("after the wait the first reply has the evidence already read and the next gets the late finding", async () => {
  using clock = stoppedClock();
  const finish = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  let look = true;
  const explorers = scriptedExplorers(
    async (tools, index) => {
      const note = await tools.invoke("obsidian_read_note", { path: "Landing.md" }, call());
      if (index === 1) return "The other reader finished.";
      opened.resolve();
      await finish.promise;
      return "Note from Friday: " + JSON.stringify(note);
    },
    () => look,
  );
  const { typed } = await session({ explorers, obsidianRead: await notes() });
  const first = typed("How will we find Mina?", "At the stairs.");
  await clock.through(opened.promise);
  await clock.skip(6000);
  const partial = await clock.through(first);
  expect(partial).toContain("Pelican stairs");
  expect(partial).toContain("The other reader finished.");
  expect(partial).not.toContain("Note from Friday:");
  finish.resolve();
  look = false;
  await clock.through(typed("Did she move it?", "Yes."));
  expect(explorers.asked[1]).toContain("Note from Friday:");
});

for (const enabled of [false, true])
  test(`small talk, background checks ${enabled ? "on" : "off"}`, async () => {
    const explorers = scriptedExplorers(
      async () => "unexpected",
      () => false,
    );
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

test("a delegated request also gives the live call its findings", async () => {
  const explorers = scriptedExplorers(async (tools) =>
    JSON.stringify(await tools.invoke("obsidian_read_note", { path: "Landing.md" }, call())),
  );
  const { onCall, realtime } = await session({ explorers, obsidianRead: await notes() });
  const prompt = await onCall("Find the pickup point.", "Pelican stairs.");
  expect(prompt).toContain("Pelican stairs");
  await until(() => realtime.backgrounds.some((b) => b.brief.includes("Pelican stairs")));
});

test("no matching record, a failed read and an ungrounded guess stay distinct", async () => {
  const explorers = scriptedExplorers(async (tools, index) => {
    if (index === 2) return "Nothing anywhere.";
    return JSON.stringify(
      await Promise.all(
        ["obsidian_find_notes", "obsidian_read_note"].map((name) =>
          tools.invoke(
            name,
            name === "obsidian_find_notes"
              ? { query: "Barque Observatory" }
              : { path: "Barque.md" },
            call(),
          ),
        ),
      ),
    );
  });
  const { typed } = await session({ explorers, obsidianRead: await notes() });
  const prompt = await typed(
    "Are the observatory passes here?",
    "I couldn't find them in the notes.",
  );
  expect(prompt).not.toContain("Nothing anywhere.");
  expect(prompt).toContain("unavailable");
  expect(prompt).toContain("configured-paths");
  expect(prompt).toContain("obsidian");
});

test("a slow decision cannot hold small talk for the full reading time", async () => {
  using clock = stoppedClock();
  const verdict = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  const explorers = scriptedExplorers(async () => "unexpected");
  explorers.judge = async () => {
    started.resolve();
    return verdict.promise;
  };
  const { typed } = await session({ explorers });
  const first = typed("Morning!", "Morning.");
  await clock.through(started.promise);
  const began = Date.now();
  await clock.skip(900);
  await clock.through(first);
  expect(Date.now() - began).toBeLessThan(6000);
  verdict.resolve(false);
  expect(explorers.runs).toBe(0);
});
