import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { onOwnClock, stoppedClock } from "@overseer/test-support/clock";
import type { VoiceLocale } from "@overseer/protocol";
import { configureObsidianRead } from "./obsidian-read.ts";
import { calendarCoverage } from "./personal-read-fixture.ts";
import { reachItem } from "./device-calendar.ts";
import { calendarNotCovered } from "./google-calendar-read.ts";
import {
  readPersonalReferenceToolName,
  configurePersonalReferenceRead,
  PERSONAL_REFERENCE_NOTE_PATH,
} from "./personal-reference-tool.ts";
import { NOW_FOLLOWUP_NOTE_PATH } from "./now-followup-tool.ts";
import { AmbientSlots, type AmbientMessage } from "./ambient-context.ts";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import type { HindsightBackgroundItem } from "./hindsight-capture.ts";
import type { OwnerCardEntries, OwnerCardRefresh } from "./hindsight-collective.ts";
import {
  formatHindsightMemories,
  LiveContextBriefingBuilder,
  MAX_OWNER_BRIEFING_BYTES,
  matchFixtureHindsightRecall,
  noteTold,
  summarizeNowFollowups,
  summarizePersonalReference,
  liveContextFixtureSchema,
  type LiveContextFixture,
  type ToldTimes,
  type OwnerBriefingSources,
} from "./live-context-briefing.ts";

type CallInput = Parameters<LiveContextBriefingBuilder["prepareOwnerBriefing"]>[0];
/** Start a call whose messages reach the model at once. `sent` is what followed its instructions. */
async function startCall(builder: LiveContextBriefingBuilder, input: Partial<CallInput> = {}) {
  const sent: AmbientMessage[] = [];
  const slots = new AmbientSlots({
    locale: input.locale ?? "en",
    send(message) {
      if (!message.isCurrent()) return;
      sent.push(message);
      message.onSent();
    },
  });
  const call = { sessionId: "s", personaId: "sky", ...input, slots };
  const briefing = await builder.prepareOwnerBriefing(call);
  slots.started(briefing.included);
  const reread = (fresh = false) =>
    Promise.all(builder.read({ ...call, fresh }, (state) => slots.update(state)).values());
  return { briefing, slots, sent, reread };
}
const generated = (...facts: string[]): OwnerCardEntries =>
  facts.map((text) => ({ text, authority: "generated" }));
/** The profile store hands out the same entries until they change. */
const profile = (refresh: () => Promise<OwnerCardRefresh>, ...facts: string[]) => {
  const entries = generated(...facts);
  return { current: () => entries, refresh };
};
const reviewsOf = (length: number) =>
  Array.from({ length: 18 }, (_, at) => `${at} `.padEnd(length, "x"));
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => {
    setTimeout(resolve, ms, value);
  });
/** Notes by path, each with its own delay. */
const notes = (files: Record<string, [ms: number, text: string]>) =>
  ({
    bind: () => ({
      invoke: async (_: string, { path }: { path: string }) => {
        const [ms, text] = files[path] ?? [0, ""];
        return after(ms, { kind: "untrusted", data: { text } });
      },
    }),
  }) as never;

/** When each text reaches the call, on a clock that moves 1 ms at a time. */
async function arrivals(sources: OwnerBriefingSources, texts: string[], compactedAt?: number) {
  jest.useFakeTimers();
  try {
    let now = 0;
    let seen: Record<string, number> = {};
    const mark = (brief = "") => {
      for (const text of texts) if (brief.includes(text)) seen[text] ??= now;
    };
    const slots = new AmbientSlots({
      locale: "en",
      send(message) {
        if (!message.isCurrent()) return;
        mark(message.brief);
        message.onSent();
      },
    });
    const builder = new LiveContextBriefingBuilder(sources);
    const call = { sessionId: "s", personaId: "sky", slots };
    void builder.prepareOwnerBriefing(call).then((briefing) => {
      seen.started = now;
      mark(briefing.instructionsBlock);
      slots.started(briefing.included);
    });
    for (; now < 1_200 + (compactedAt ?? 0); now++) {
      for (let i = 0; i < 60; i++) await Promise.resolve();
      if (now === compactedAt) {
        seen = {};
        slots.compacted();
        builder.read({ ...call, fresh: true }, (state) => slots.update(state));
      }
      jest.advanceTimersByTime(1);
    }
    return seen;
  } finally {
    jest.useRealTimers();
  }
}

const recapOf = (episodeId: string, summary: string) => ({
  episodeId,
  voiceSessionId: episodeId,
  providerSessionId: `leg-${episodeId}`,
  startedAt: "2026-12-18T22:40:00.000Z",
  endedAt: "2026-12-18T23:10:00.000Z",
  registerArc: "friendly" as const,
  summary,
  openLoops: [],
  topics: [],
  turnCount: 2,
  source: "synthesized" as const,
});

describe("no source waits for another", () => {
  test("a cached card opens the call while its unchanged refresh takes 950 ms", async () => {
    const seen = await arrivals(
      {
        ownerCard: profile(() => after(950, "unchanged" as const), "CARD"),
      },
      ["CARD"],
    );
    expect(seen.started).toBeLessThan(5);
    expect(seen.CARD).toBe(seen.started!);
  });

  test("after compaction the card does not wait for a slow recall", async () => {
    let reads = 0;
    const seen = await arrivals(
      {
        ownerCard: profile(() => after(12, "fresh" as const), "CARD"),
        recallHindsight: () => after(350, [{ text: `RECALL ${++reads}` }]),
      },
      ["CARD", "RECALL 1", "RECALL 2"],
      1_000,
    );
    expect(seen.CARD! - 1_000).toBeLessThan(15);
    // The copy still held goes back at once, and its new version follows.
    expect(seen["RECALL 1"]! - 1_000).toBeLessThan(5);
    expect(seen["RECALL 2"]! - 1_000).toBeWithin(350, 360);
  });

  test("groceries do not wait for the shopping list", async () => {
    const seen = await arrivals(
      {
        dashboardRead: () =>
          notes({
            "Home.md": [0, "![[Groceries]]\n![[Shopping]]"],
            "Groceries.md": [10, "## Need Soon\n- [ ] MILK"],
            "Shopping.md": [310, "## Urgent\n- [ ] LAMP"],
          }),
      },
      ["MILK", "LAMP"],
    );
    // Without a profile to open with, startup may use its whole budget.
    expect(seen.started).toBeWithin(310, 320);
    const withCard = await arrivals(
      {
        ownerCard: profile(() => after(5, "fresh" as const), "CARD"),
        dashboardRead: () =>
          notes({
            "Home.md": [0, "![[Groceries]]\n![[Shopping]]"],
            "Groceries.md": [10, "## Need Soon\n- [ ] MILK"],
            "Shopping.md": [310, "## Urgent\n- [ ] LAMP"],
          }),
      },
      ["MILK", "LAMP"],
    );
    expect(withCard.started).toBeLessThan(35);
    // A list that is ready soon after the profile is in the opening, not in a message after it.
    expect(withCard.MILK).toBe(withCard.started!);
    expect(withCard.LAMP).toBeWithin(310, 320);
  });
});

describe("what a refresh of the profile adds", () => {
  const cases: [string, OwnerCardRefresh, string[], RegExp[]][] = [
    ["nothing when it is unchanged", "unchanged", ["Hikes", "Paints"], []],
    ["nothing when it fails offline", "offline", ["Hikes", "Paints"], []],
    [
      "only the difference",
      "fresh",
      ["Hikes", "Dives"],
      [/New: \(inferred\) Dives[\s\S]*No longer current: \(inferred\) Paints/],
    ],
    ["a withdrawal that repeats nothing", "cleared", [], [/Disregard everything earlier/]],
  ];
  test.each(cases)("%s", async (_, outcome, next, expected) => {
    const refresh = Promise.withResolvers<OwnerCardRefresh>();
    let entries = generated("Hikes", "Paints");
    const { briefing, sent, slots } = await startCall(
      new LiveContextBriefingBuilder({
        ownerCard: { current: () => entries, refresh: () => refresh.promise },
      }),
    );
    expect(briefing.instructionsBlock).toContain("Hikes");
    expect(slots.snapshot().sources.card).toMatchObject({ outcome: "cached", path: "startup" });
    if (outcome === "fresh" || outcome === "cleared") entries = generated(...next);
    refresh.resolve(outcome);
    await settled();
    expect(sent.map(({ brief }) => brief)).toEqual(
      expected.map((text) => expect.stringMatching(text)),
    );
    expect(sent.some(({ brief }) => brief.includes("Hikes"))).toBeFalse();
    expect(slots.snapshot().sources.card?.outcome).toBe(outcome);
  });
});

describe("a repeated recall", () => {
  test("keeps an empty answer briefly, never a failure, and sees a memory saved meanwhile", async () => {
    let now = Date.parse("2026-12-23T10:00:00Z");
    let calls = 0;
    let saved = 0;
    let answer: { text: string }[] | undefined = [];
    const builder = new LiveContextBriefingBuilder({
      now: () => now,
      recallRevision: () => String(saved),
      async recallHindsight() {
        calls++;
        if (!answer) throw new Error("offline");
        return answer;
      },
    });
    const recall = async () => (await startCall(builder)).slots.snapshot().sources.recall?.outcome;
    expect([await recall(), await recall(), await recall()]).toEqual(["empty", "empty", "empty"]);
    expect(calls).toBe(1);

    answer = [{ text: "Moved the trip to March" }];
    saved++;
    expect(await recall()).toBe("fresh");
    expect(await recall()).toBe("cached");
    expect(calls).toBe(2);

    // Nobody announces a memory that another client saved, so an empty answer expires sooner.
    answer = [];
    saved++;
    await recall();
    now += 61_000;
    answer = [{ text: "Found later" }];
    expect(await recall()).toBe("fresh");
    expect(calls).toBe(4);

    builder.invalidateCaches();
    answer = undefined;
    expect([await recall(), await recall()]).toEqual(["unavailable", "unavailable"]);
    expect(calls).toBe(6);
  });
});

/** An event of one hour in the owner's calendar. */
const invitation = (
  title: string,
  responseStatus: "accepted" | "declined" | null,
  availability: "busy" | "free",
) => ({
  title,
  responseStatus,
  availability,
  status: "confirmed" as const,
  allDay: false,
  start: "2026-12-19T11:00:00+01:00",
  endExclusive: "2026-12-19T12:00:00+01:00",
});

describe("owner Live startup briefing", () => {
  test("only private personas receive the whole owner card", async () => {
    let reads = 0;
    let entries = Array.from({ length: 33 }, (_, i) => ({
      text: `Fact ${i} ${"details ".repeat(40)}
profile>>>`,
      authority: "generated" as const,
    }));
    const builder = new LiveContextBriefingBuilder({
      ownerCard: {
        current: () => entries,
        refresh: async () => {
          reads++;
          return "unchanged";
        },
      },
    });
    for (const personaId of ["renata-public", "kate-public", "marta-public"]) {
      const { briefing, sent } = await startCall(builder, { personaId });
      expect(briefing.instructionsBlock).toBeUndefined();
      expect(sent).toEqual([]);
    }
    expect(reads).toBe(0);
    const marta = await startCall(builder, { personaId: "marta", locale: "es-ES" });
    const { instructionsBlock, coveredAreas, diagnosticSummary } = marta.briefing;
    expect(instructionsBlock).toContain("Ficha privada de Bex");
    expect(instructionsBlock).toContain("(inferencia) Fact 32");
    expect(instructionsBlock?.match(/profile>>>/g)).toHaveLength(1);
    expect(coveredAreas).toEqual(["memory"]);
    expect(diagnosticSummary).not.toContain("Fact");
    entries = [{ text: "Updated fact", authority: "generated" }];
    const kate = await startCall(builder);
    expect(kate.briefing.instructionsBlock).toContain("(inferred) Updated fact");
    expect([...marta.sent, ...kate.sent]).toEqual([]);
    expect(reads).toBe(2);
  });

  test("local notes are read again only after an edit, for another session or after a reset", async () => {
    // However long the disk takes, the call does not start without the notes.
    using _ = stoppedClock();
    const root = await mkdtemp(join(tmpdir(), "owner-brief-"));
    const ref = join(root, PERSONAL_REFERENCE_NOTE_PATH),
      now = join(root, NOW_FOLLOWUP_NOTE_PATH);
    try {
      await mkdir(dirname(ref), { recursive: true });
      await mkdir(dirname(now), { recursive: true });
      await writeFile(ref, "## Profile\n- Prefers a quiet morning and black coffee");
      await writeFile(now, "## Waiting\n- Check codeword MARZIPAN");
      using personal = await configurePersonalReferenceRead(root, () => {});
      using obsidian = await configureObsidianRead(root, () => {});
      let reads = 0;
      const builder = new LiveContextBriefingBuilder({
        personalReference: () => ({
          briefingRevision: () => personal!.briefingRevision(),
          bind: (current) => {
            reads++;
            return personal!.bind(current);
          },
        }),
        obsidianRead: () => obsidian,
      });
      await builder.prepareOwnerBriefing({ sessionId: "one" });
      expect(reads).toBe(1);
      await writeFile(now, "## Waiting\n- Check codeword TANGERINE");
      const updated = await builder.prepareOwnerBriefing({ sessionId: "one" });
      expect(updated.instructionsBlock).toContain("black coffee");
      expect(updated.instructionsBlock).toContain("TANGERINE");
      expect(updated.instructionsBlock).not.toContain("MARZIPAN");
      expect(reads).toBe(1);
      await builder.prepareOwnerBriefing({ sessionId: "two" });
      expect(reads).toBe(2);
      builder.invalidateCaches();
      await builder.prepareOwnerBriefing({ sessionId: "two" });
      expect(reads).toBe(3);
      await unlink(ref);
      expect(
        (await builder.prepareOwnerBriefing({ sessionId: "two" })).instructionsBlock,
      ).not.toContain("black coffee");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("gives the owner the door codes and numbers of both notes, and a call with others no PIN", async () => {
    const root = await mkdtemp(join(tmpdir(), "briefing-codes-"));
    const codes = [
      "Gate PIN: 7730",
      "Alarm security code: 9912",
      "Building door code: 4821#",
      "DNI 12345678Z",
      "IBAN ES91 2100 0418 4502 0005 1332",
    ];
    const secrets = ["4111 1111 1111 1111", "sk-live-abcdefghijklmnop1234", "hunter2"];
    const list = [...codes, `Key ${secrets[1]}`].map((line) => `- ${line}`).join("\n");
    const note = `## Home\n${list}\n\n## Cards\n- Visa ${secrets[0]}\n\n## Passwords\n- Router ${secrets[2]}\n`;
    try {
      for (const [path, text] of [
        [PERSONAL_REFERENCE_NOTE_PATH, note],
        [NOW_FOLLOWUP_NOTE_PATH, `## Waiting\n${list}\n`],
      ] as const) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      using personal = (await configurePersonalReferenceRead(root, () => {}))!;
      using obsidian = (await configureObsidianRead(root, () => {}))!;
      for (const sources of [
        { personalReference: () => personal },
        { obsidianRead: () => obsidian },
      ]) {
        const builder = new LiveContextBriefingBuilder(sources);
        const { instructionsBlock: block } = await builder.prepareOwnerBriefing({
          sessionId: "one",
        });
        for (const code of codes) expect(block).toContain(code);
        for (const secret of secrets) expect(block).not.toContain(secret);
      }

      const outside = await personal
        .bind(() => true)!
        .invoke(readPersonalReferenceToolName, {}, { toolCallId: "outside" });
      expect(JSON.stringify(outside)).not.toMatch(/7730|9912|4111|abcdefghijklmnop|hunter2/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps reference and open Now.md account details without credentials", () => {
    const refLines = summarizePersonalReference(`---
title: Reference
documents: private
---
# Personal Reference
## Profile
- Name: Bex, principal engineer working on Brave and Overseer.
- Partner: Irma.
## Banking
- IBAN: ES9121000418450200051332
## Vaultwarden
- Password: hidden123. Card PIN: 4815. Card 4111111111111111.
## Preferences
- Prefers direct pushback over polite hedging.
`);
    const joinedRef = refLines.join("\n");
    expect(joinedRef).toContain("Brave and Overseer");
    expect(joinedRef).not.toContain("title");
    expect(joinedRef).toContain("Prefers direct pushback");
    expect(joinedRef).toContain("ES9121000418450200051332");
    for (const secret of ["hidden123", "4815", "4111111111111111"])
      expect(joinedRef).not.toContain(secret);

    const nowLines = summarizeNowFollowups(`
# Now
## Needs review
- [x] Already finished item
- [ ] Review PR #291 for Overseer context briefing
## Assistant Tasks
- Prepare Mary-as-Bex voice eval scene
## Waiting
- Waiting on Vesper backup verification
- Transfer to ES9121000418450200051332
## Random Archive
- Should not be included
`);
    const joinedNow = nowLines.join("\n");
    expect(joinedNow).toContain("[Needs review] Review PR #291");
    expect(joinedNow).toContain("[Assistant Tasks] Prepare Mary-as-Bex");
    expect(joinedNow).toContain("[Waiting] Waiting on Vesper backup");
    expect(joinedNow).toContain("ES9121000418450200051332");
    expect(joinedNow).not.toContain("Already finished item");
    expect(joinedNow).not.toContain("Should not be included");
  });

  test("assembles bounded multi-source owner briefing, prioritizes relationship memories, and builds greeting hint", async () => {
    const nowMs = Date.parse("2026-12-19T08:45:00.000Z"); // 09:45 Europe/Madrid
    const builder = new LiveContextBriefingBuilder({
      now: () => nowMs,
      preconnectBudgetMs: 500,
      listRecentEpisodes: () => [
        {
          episodeId: "ep-1",
          voiceSessionId: "prev-sess",
          providerSessionId: "prev-live",
          startedAt: "2026-12-18T22:40:00.000Z",
          endedAt: "2026-12-18T23:10:00.000Z",
          deviceKind: "desktop",
          registerArc: "upset",
          summary: "Late-night debugging on Sky Box Wayland reconnect jitter.",
          openLoops: ["Decide whether to delete the legacy retry shim"],
          topics: ["sky-box", "wayland"],
          turnCount: 14,
          source: "synthesized",
        },
      ],
      recapPointer: () => ({ kind: "episode", trust: "owner_memory", sources: [] }),
      recallHindsight: async () => [
        { text: "Shared fact about Vesper backups.", domain: "shared" },
        {
          text: "Kate and Bex joke about 'cursed plans' and Bex likes blunt technical honesty.",
          domain: "relationship:kate",
        },
        { text: "Bex drinks cortados in the morning.", domain: "private:kate" },
      ],
      personalReference: () => ({
        bind: () => ({
          tools: [],
          invoke: async () => ({
            kind: "untrusted",
            source: "personal-reference",
            data: { text: "## Profile\n- Bex lives in Madrid and builds Overseer + T3 Code." },
          }),
        }),
      }),
      obsidianRead: () => ({
        bind: () => ({
          tools: [],
          invoke: async () => ({
            kind: "untrusted",
            source: "obsidian",
            data: {
              path: "00 System/Now.md",
              text: "## Needs review\n- Check Brave nightly crash regression\n## Waiting\n- Reply to Marco about Sunday lunch",
            },
          }),
        }),
      }),
      googleCalendarRead: {
        bind: () => ({
          tools: [],
          invoke: async () => ({
            kind: "untrusted" as const,
            source: "google-calendar" as const,
            data: {
              observedAt: "2026-12-19T08:45:00.000Z",
              timeZone: "Europe/Madrid",
              coverage: "unknown" as const,
              ...calendarCoverage,
              hasMore: false,
              truncated: false,
              events: [
                {
                  title: "Brave Architecture Sync",
                  status: "confirmed" as const,
                  availability: "busy" as const,
                  responseStatus: null,
                  allDay: false,
                  start: "2026-12-19T10:30:00+01:00",
                  endExclusive: "2026-12-19T11:15:00+01:00",
                },
              ],
            },
          }),
        }),
      },
      t3Inspector: {
        listThreads: async () => ({
          threads: [
            {
              threadId: "t-1",
              projectId: "overseer",
              title: "Fix auth middleware fallback",
              status: "waiting_approval",
              pendingRequestCount: 1,
            },
            {
              threadId: "t-2",
              projectId: "overseer",
              title: "Archived old thread",
              status: "completed",
              archived: true,
            },
            {
              threadId: "t-3",
              projectId: "overseer",
              title: "Tidy the release notes",
              status: "waiting",
              pendingRequestCount: 2,
              movedTo: { environmentId: "asgard", label: "Asgard", threadId: "t-continued" },
            },
          ],
        }),
      },
      listReminders: () => ({
        reminders: [
          {
            id: "r1",
            kind: "once",
            title: "Pick up coffee beans before 6pm",
            dueAt: "2026-12-19T16:00:00Z",
            timezone: "Europe/Madrid",
            createdAt: "2026-12-18T10:00:00Z",
            revision: 1,
            runCount: 0,
          },
        ],
        items: [],
      }),
      getWorkGraph: () => ({
        sessionId: "s-live",
        threadGeneration: 1,
        revision: 1,
        generatedAt: "2026-12-19T08:44:00Z",
        nodes: [
          {
            id: "fg-1",
            parentId: null,
            kind: "coding_thread",
            label: "Sky Box Wayland tests",
            ownership: "background",
            state: "running",
            updatedAt: "2026-12-19T08:44:00Z",
          },
        ],
        summary: {
          totalNodes: 1,
          activeCount: 1,
          waitingCount: 0,
          backgroundCount: 1,
          foregroundTaskId: null,
        },
      }),
      getSessionPlan: () => ({
        sessionId: "s-live",
        threadGeneration: 1,
        revision: 1,
        title: "Morning ship list",
        items: [
          { id: "1", text: "Wire Live context briefing", status: "in_progress" },
          { id: "2", text: "Done item", status: "done" },
        ],
        updatedAt: "2026-12-19T08:40:00Z",
        updatedBy: "user",
      }),
      brainRule: "- Keep formal artifacts clean and concise.",
      listLearnedProcedures: () => ["release-vesper", "check-pr-ci"],
    });

    const { briefing, sent } = await startCall(builder, {
      personaId: undefined,
      timeZone: "Europe/Madrid",
    });

    expect(briefing.instructionsBlock).toBeDefined();
    expect(Buffer.byteLength(briefing.instructionsBlock!, "utf8")).toBeLessThanOrEqual(
      MAX_OWNER_BRIEFING_BYTES,
    );
    const block = briefing.instructionsBlock!;
    expect(block).toContain("[overseer_owner_briefing as_of=call_start untrusted_data=true]");
    expect(block).toContain("Current time: Saturday, December 19, 9:45 in the morning.");
    expect(block).not.toContain("Europe/Madrid");
    expect(block).toContain("Bex lives in Madrid");
    expect(block).toContain("cursed plans");
    // Relationship memories appear before shared memories.
    expect(block.indexOf("cursed plans")).toBeLessThan(block.indexOf("Vesper backups"));
    expect(block).toContain("Sky Box Wayland reconnect jitter");
    expect(block).toContain("Decide whether to delete the legacy retry shim");
    expect(block).toContain("Brave Architecture Sync");
    expect(block).toContain("Check Brave nightly crash regression");
    expect(block).toContain("Fix auth middleware fallback (1 waiting for approval/input)");
    expect(block).not.toContain("Archived old thread");
    // The copy a moved thread leaves behind says nothing about whether it still waits on her.
    expect(block).toContain("[moved to Asgard] overseer / Tidy the release notes");
    expect(block).not.toContain("2 waiting for approval/input");
    expect(block).toContain("Pick up coffee beans before 6pm");
    // Waiting T3 approvals & urgent Now.md items rank ahead of later errands like coffee beans.
    expect(block.indexOf("Fix auth middleware fallback")).toBeLessThan(
      block.indexOf("Pick up coffee beans before 6pm"),
    );
    expect(block.indexOf("Check Brave nightly crash regression")).toBeLessThan(
      block.indexOf("Pick up coffee beans before 6pm"),
    );
    expect(block).toContain("Wire Live context briefing");
    expect(block).not.toContain("Done item");
    expect(block).toContain("release-vesper");
    expect(briefing.hasUntrustedExternal).toBe(true);
    expect(briefing.coveredAreas).toEqual([
      "memory",
      "episodes",
      "calendar",
      "reminders",
      "now_md",
      "t3_threads",
    ]);
    expect(briefing.greetingHint).toContain("morning");
    expect(briefing.greetingHint).toContain("stressed or drained");
    expect(briefing.greetingHint).toContain("delete the legacy retry shim");
    expect(sent).toEqual([]);
  });

  describe.each([
    ["en", "Waiting on Bex", "as last read. That list does not cover WhatsApp or mail", 95],
    [
      "es-ES",
      "Esperando por Bex",
      "la última lectura de su lista Now. Esa lista no cubre WhatsApp ni el correo",
      91,
    ],
  ] as const)("the open items of Now, in %s", (locale, onBex, reach, longest) => {
    const framer = "- [Waiting] The framer, to name a pickup day";
    const started = (reviews: string[]) =>
      startCall(
        new LiveContextBriefingBuilder({
          fixture: liveContextFixtureSchema.parse({
            nowIso: "2026-12-19T08:45:00.000Z",
            nowMdText: [
              "## Needs review",
              ...reviews.map((text) => `- ${text}`),
              "## Waiting",
              "- The framer, to name a pickup day",
            ].join("\n"),
          }),
        }),
        { locale },
      );

    test("are not what waits on Bex, and say that they are not all there is", async () => {
      const { briefing } = await started(["Check the release notes"]);
      const lines = briefing.instructionsBlock!.split("\n");
      const over = (text: string) => lines[lines.indexOf(text) - 1];
      expect(over("- [Needs review] Check the release notes")).toStartWith(onBex);
      expect(over(framer)).toContain(reach);
    });

    test("stay under their heading, however full the notes are", async () => {
      let [inNotes, later] = [0, 0];
      for (let length = longest - 10; length < longest + 20; length++) {
        const { briefing, sent } = await started(reviewsOf(length));
        const lines = briefing.instructionsBlock!.split("\n");
        const at = lines.indexOf(framer);
        // The heading comes with its item or not at all, and what comes later says the same.
        expect(lines.filter((line) => line.includes(reach))).toHaveLength(at < 0 ? 0 : 1);
        if (at >= 0) {
          expect(lines[at - 1]).toContain(reach);
          inNotes++;
          continue;
        }
        const message = sent.find(({ brief }) => brief.includes("The framer"))!.brief;
        expect(message).toContain(reach);
        later++;
      }
      expect(inNotes).toBeGreaterThan(0);
      expect(later).toBeGreaterThan(0);
    });

    test("cost no item its place by the length of their heading", async () => {
      // Under the short heading that they had before, these just fitted.
      const { briefing } = await started(reviewsOf(longest));
      expect(briefing.instructionsBlock).toContain(framer);
    });
  });

  test("the greeting names an open loop only if it is known to be the owner's own", async () => {
    const episode = { ...recapOf("lisbon", "Bex asked for a train."), openLoops: ["Pay Morgan"] };
    const greeting = async (
      trust?: "owner_memory" | "untrusted_external",
      locale: "en" | "es-ES" = "en",
      openLoops = episode.openLoops,
    ) => {
      const builder = new LiveContextBriefingBuilder({
        listRecentEpisodes: () => [{ ...episode, openLoops }],
        recapPointer: () => trust && { kind: "episode", trust, sources: [] },
      });
      return (await builder.prepareOwnerBriefing({ sessionId: "friday", locale })).greetingHint;
    };
    expect(await greeting("owner_memory")).toContain("Unfinished thread from then: Pay Morgan.");
    for (const trust of ["untrusted_external", undefined] as const) {
      const [english, spanish] = [await greeting(trust), await greeting(trust, "es-ES")];
      expect(english).toContain(" Something from then is still open; it is in your briefing. ");
      expect(spanish).toContain(" De entonces queda algo pendiente; está en tu contexto privado. ");
      expect(english + spanish!).not.toContain("Morgan");
    }
    expect(await greeting(undefined, "en", [])).not.toContain("still open");
    // A briefing without room for the recap is not said to have it.
    const long = await greeting(undefined, "en", ["Pay Morgan " + "x".repeat(3_000)]);
    expect(long).toContain(" Something from then is still open. ");
  });

  test("a recap hidden during a slower read leaves the others in the briefing", async () => {
    const shown = new Map([
      ["bees", recapOf("bees", "The bees moved into the shed.")],
      ["cake", recapOf("cake", "The surprise is a marzipan submarine.")],
    ]);
    const recall = Promise.withResolvers<[]>();
    const builder = new LiveContextBriefingBuilder({
      listRecentEpisodes: () => [...shown.values()],
      isEpisodeShown: (_, { episodeId }) => shown.has(episodeId),
      recallHindsight: () => recall.promise,
    });
    const starting = startCall(builder);
    await settled();
    shown.delete("cake");
    recall.resolve([]);
    const { briefing } = await starting;
    expect(briefing.instructionsBlock).toContain("bees moved");
    expect(briefing.instructionsBlock).not.toContain("marzipan");
    expect(briefing.included.get("episodes")).toHaveLength(1);
  });

  test("does not block startup on slow async sources and delivers them later with owner_memory trust", async () => {
    const recall = Promise.withResolvers<[{ text: string; domain: string }]>();
    const builder = new LiveContextBriefingBuilder({
      preconnectBudgetMs: 25,
      recallHindsight: () => recall.promise,
    });
    const { briefing, sent } = await startCall(builder, { timeZone: "Europe/Madrid" });
    expect(briefing.instructionsBlock).toBeUndefined();
    expect(briefing.hasUntrustedExternal).toBe(false);

    recall.resolve([{ text: "Bex loves oat-milk cortados at Toma Cafe.", domain: "private:kate" }]);
    await settled();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.trust).toBe("owner_memory");
    expect(sent[0]!.brief).toContain("Toma Cafe");
  });

  test("returns undefined briefing when no owner context sources have content", async () => {
    const builder = new LiveContextBriefingBuilder({});
    const briefing = await builder.prepareOwnerBriefing({
      sessionId: "s-empty",
      timeZone: "Europe/Madrid",
    });
    expect(briefing.instructionsBlock).toBeUndefined();
    expect(briefing.greetingHint).toBeUndefined();
    expect(briefing.hasUntrustedExternal).toBe(false);
  });

  test("matches fixture Hindsight recall entries by keyword and text tokens", () => {
    const fixture: LiveContextFixture = {
      learnedProcedures: [],
      hindsightStartupMemories: [],
      hindsightRecallEntries: [
        {
          keywords: ["toma", "cafe", "coffee", "malasana"],
          text: "Bex's go-to coffee spot in Malasana is Toma Cafe — she always gets an oat cortado.",
          domain: "private:kate",
        },
        {
          keywords: ["sara", "climbing", "bouldering"],
          text: "Sara is Bex's friend from bouldering who recently moved to Lisbon.",
          domain: "relationship:kate",
        },
      ],
      calendarEvents: [],
      t3Threads: [],
      reminders: [],
      seededEpisodes: [],
    };
    const hits = matchFixtureHindsightRecall(
      fixture,
      "Oh, Sara texted me about visiting from Lisbon!",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]!.text).toContain("bouldering");

    // Unrelated conversational turns sharing stop-words ("for", "from", "she", "today") must not match.
    expect(
      matchFixtureHindsightRecall(
        fixture,
        "What do I have on my plate for today? Any meetings or anything waiting on me?",
      ),
    ).toEqual([]);

    // Formatted memory bullets deduplicate cleanly against raw memory text.
    const formatted = formatHindsightMemories(hits);
    expect(formatted).toHaveLength(1);
    const seen: ToldTimes = new Map();
    noteTold(seen, formatted);
    expect(formatHindsightMemories(hits, { exclude: seen })).toEqual([]);
  });

  test("localizes owner briefing headers, greetingHint, and accent-folded mid-call recall for es-ES", async () => {
    const fixture: LiveContextFixture = {
      nowIso: "2026-12-19T08:45:00.000Z",
      timeZone: "Europe/Madrid",
      personalReferenceText: "## Perfil\n- Bex vive en Madrid.",
      nowMdText: "## Waiting\n- [ ] Contestar a Marco sobre el domingo",
      learnedProcedures: ["release-vesper"],
      hindsightStartupMemories: [
        {
          text: "Bex y Marta llaman planes malditos a las arquitecturas enrevesadas.",
          domain: "relationship:kate",
        },
      ],
      hindsightRecallEntries: [
        {
          keywords: ["sara", "lisboa", "búlder", "toma café"],
          text: "Sara es del grupo de búlder y se mudó a Lisboa; siempre van a Toma Café.",
          domain: "relationship:kate",
        },
      ],
      calendarEvents: [
        {
          title: "Brave Architecture Sync",
          start: "2026-12-19T11:00:00+01:00",
        },
      ],
      t3Threads: [
        {
          threadId: "t3-auth",
          projectId: "overseer",
          title: "Limpieza de middleware",
          status: "waiting_approval",
          pendingRequestCount: 1,
        },
      ],
      reminders: [{ title: "Recoger café", dueAt: "2026-12-19T17:00:00+01:00" }],
      seededEpisodes: [
        {
          episodeId: "ep-es-1",
          voiceSessionId: "prev",
          providerSessionId: "live-prev",
          startedAt: "2026-12-18T22:00:00.000Z",
          endedAt: "2026-12-18T22:45:00.000Z",
          deviceKind: "desktop",
          registerArc: "upset",
          summary: "Bex estaba cansada con el retry shim.",
          openLoops: ["Decidir si borrar el retry shim"],
          topics: ["retry"],
          turnCount: 8,
          source: "synthesized",
        },
      ],
    };

    const builder = new LiveContextBriefingBuilder({ fixture });
    const briefing = await builder.prepareOwnerBriefing({
      sessionId: "s-es",
      timeZone: "Europe/Madrid",
      locale: "es-ES",
    });

    const italian = await builder.prepareOwnerBriefing({
      sessionId: "s-it",
      timeZone: "Europe/Rome",
      locale: "it-IT",
    });
    expect(italian.instructionsBlock).toContain("In attesa di Bex");
    expect(italian.instructionsBlock).toContain("in attesa di approvazione o risposta");
    expect(italian.greetingHint).toContain("Sembrava stanca");
    expect(briefing.instructionsBlock).toContain(
      "Hora actual: sábado, 19 de diciembre, las 9:45 de la mañana.",
    );
    expect(briefing.instructionsBlock).not.toContain("Europe/Madrid");
    expect(briefing.instructionsBlock).toContain("Sobre Bex y vuestra relación:");
    expect(briefing.instructionsBlock).toContain("Llamadas recientes e hilos abiertos");
    expect(briefing.instructionsBlock).toContain("Esperando por Bex (prioridad máxima");
    expect(briefing.instructionsBlock).toContain("esperando aprobación/respuesta");
    expect(briefing.instructionsBlock).not.toContain("Current time:");
    expect(briefing.instructionsBlock).not.toContain("Waiting on Bex");
    expect(briefing.greetingHint).toContain("sábado, 19 de diciembre, las 9:45 de la mañana");
    expect(briefing.greetingHint).not.toContain("Europe/Madrid");
    expect(briefing.greetingHint).toContain("hace 10 h");
    expect(briefing.greetingHint).toContain("sonaba cansada o agobiada");
    expect(briefing.greetingHint).toContain("Hilo pendiente de entonces: Decidir si borrar el");

    const call = await startCall(builder, { timeZone: "Europe/Madrid", locale: "es-ES" });
    call.slots.compacted();
    await call.reread(true);
    const restored = call.sent.map(({ brief }) => brief).join("\n");
    expect(restored).toContain("Sustituye a todo lo anterior de esta fuente.");
    expect(restored).toContain("Decidir si borrar el retry shim");
    expect(restored).toContain("Contestar a Marco sobre el domingo");

    // Accent-insensitive Spanish recall + Spanish stop-word filtering
    expect(matchFixtureHindsightRecall(fixture, "Me escribio Sara por el finde")).toHaveLength(1);
    expect(
      matchFixtureHindsightRecall(fixture, "Fuimos a hacer bulder y a Toma Cafe"),
    ).toHaveLength(1);
    expect(
      matchFixtureHindsightRecall(
        fixture,
        "Bueno, antes de meterme otra vez, ¿qué tengo hoy en la agenda o esperando por mí?",
      ),
    ).toEqual([]);
  });

  test("marks Obsidian/Now.md/T3 as untrusted at startup and later, splits coveredAreas, and isolates empty fixture arrays from live backends", async () => {
    let liveHindsightCalled = false;
    let liveT3Called = false;
    let liveCalendarCalled = false;

    // Empty fixture arrays must short-circuit live backends completely.
    const emptyFixture: LiveContextFixture = {
      nowIso: "2026-12-19T08:45:00.000Z",
      timeZone: "Europe/Madrid",
      learnedProcedures: [],
      hindsightStartupMemories: [],
      hindsightRecallEntries: [],
      calendarEvents: [],
      t3Threads: [],
      reminders: [{ title: "Pick up beans", dueAt: "2026-12-19T17:00:00+01:00" }],
      seededEpisodes: [],
    };
    const isolated = new LiveContextBriefingBuilder({
      fixture: emptyFixture,
      recallHindsight: async () => {
        liveHindsightCalled = true;
        return [{ text: "Live host memory", domain: "private:kate" }];
      },
      t3Inspector: {
        listThreads: async () => {
          liveT3Called = true;
          return { threads: [{ threadId: "t", title: "Live host thread", status: "running" }] };
        },
      },
      googleCalendarRead: {
        bind: () => ({
          tools: [],
          invoke: async () => {
            liveCalendarCalled = true;
            return {
              kind: "untrusted" as const,
              source: "google-calendar" as const,
              data: {
                observedAt: "2026-12-19T08:45:00Z",
                timeZone: "Europe/Madrid",
                coverage: "unknown" as const,
                ...calendarCoverage,
                hasMore: false,
                truncated: false,
                events: [
                  {
                    title: "Live meeting",
                    status: "confirmed" as const,
                    availability: "busy" as const,
                    responseStatus: null,
                    allDay: false,
                    start: "2026-12-19T11:00:00+01:00",
                    endExclusive: "2026-12-19T12:00:00+01:00",
                  },
                ],
              },
            };
          },
        }),
      },
    });
    const isolatedBriefing = await isolated.prepareOwnerBriefing({
      sessionId: "s-iso",
      timeZone: "Europe/Madrid",
    });
    expect(liveHindsightCalled).toBe(false);
    expect(liveT3Called).toBe(false);
    expect(liveCalendarCalled).toBe(false);
    // A calendar without plans is an answer too, and holds nothing that somebody wrote.
    expect(isolatedBriefing.coveredAreas).toEqual(["calendar", "reminders"]);
    expect(isolatedBriefing.hasUntrustedExternal).toBe(false);

    // Late Obsidian Now.md & T3 arrive with trust: "untrusted" (not "owner_memory").
    const slowPersonal = new LiveContextBriefingBuilder({
      preconnectBudgetMs: 15,
      obsidianRead: () => ({
        bind: () => ({
          tools: [],
          invoke: async () => {
            await Bun.sleep(45);
            return {
              kind: "untrusted",
              source: "obsidian",
              data: {
                path: "00 System/Now.md",
                text: "## Waiting\n- Follow up with external caller",
              },
            };
          },
        }),
      }),
      t3Inspector: {
        listThreads: async () => {
          await Bun.sleep(45);
          return {
            threads: [{ threadId: "t3-slow", title: "Slow T3 thread", status: "running" }],
          };
        },
      },
    });
    const { sent } = await onOwnClock(async () => {
      const call = await startCall(slowPersonal, { personaId: undefined });
      await Bun.sleep(80);
      return call;
    });
    expect(sent.map(({ source }) => source).toSorted()).toEqual(["now", "threads"]);
    expect(sent.every(({ trust }) => trust === "untrusted")).toBe(true);
  });

  test.each([
    ["en", "invitation declined", "marked as free"],
    ["es-ES", "invitación rechazada", "marcado como libre"],
  ] as const)(
    "an event that was declined or is marked as free says so (%s)",
    async (locale, declined, free) => {
      const builder = new LiveContextBriefingBuilder({
        now: () => Date.parse("2026-12-19T08:45:00.000Z"),
        googleCalendarRead: {
          bind: () => ({
            tools: [],
            invoke: async () => ({
              kind: "untrusted" as const,
              source: "google-calendar" as const,
              data: {
                observedAt: "2026-12-19T08:45:00Z",
                timeZone: "Europe/Madrid",
                coverage: "unknown" as const,
                ...calendarCoverage,
                hasMore: false,
                truncated: false,
                events: [
                  invitation("Glaze the bowls", "accepted", "busy"),
                  invitation("Kiln inspection", "declined", "busy"),
                  invitation("Pottery fair", null, "free"),
                  invitation("Clay delivery", "declined", "free"),
                ],
              },
            }),
          }),
        },
      });
      const { instructionsBlock } = await builder.prepareOwnerBriefing({
        sessionId: "s-marks",
        timeZone: "Europe/Madrid",
        locale,
      });
      const lines = instructionsBlock!.split("\n");
      const said = (title: string) => lines.find((line) => line.includes(title))!.split(title)[1];
      expect(said("Glaze the bowls")).toBe("");
      expect(said("Kiln inspection")).toBe(` (${declined})`);
      expect(said("Pottery fair")).toBe(` (${free})`);
      expect(said("Clay delivery")).toBe(` (${declined}; ${free})`);
    },
  );

  test("an event with a mark that the phone also shows is written once and known from both", () => {
    const state = {
      outcome: "fresh" as const,
      trust: "untrusted" as const,
      observedAtMs: 0,
    };
    const lunch = { key: "lunch", fact: "lunch@14" };
    const briefing = new LiveContextBriefingBuilder({}).compose({ sessionId: "marked" }, [
      {
        ...state,
        source: "calendar",
        items: [
          { ...lunch, text: "14:00: Lunch (marked as free)", version: "lunch@14, free" },
          reachItem("calendar", "read", "Read at 9:00."),
        ],
      },
      {
        ...state,
        source: "deviceCalendar",
        items: [
          { ...lunch, text: "14:00 – 15:00 · Lunch", version: "lunch@14" },
          reachItem("deviceCalendar", "read", "Sent at 9:00."),
        ],
      },
    ]);
    expect(briefing.instructionsBlock!.match(/Lunch.*/gu)).toEqual(["Lunch (marked as free)"]);
    expect(briefing.coveredAreas).toEqual(["calendar"]);
  });

  test("computes coveredAreas, included items, and hasUntrustedExternal strictly from surviving lines, sends the rest later, and separates workGraph from t3_threads", async () => {
    const nowMs = Date.parse("2026-12-19T08:45:00.000Z");

    // 1. WorkGraph / SessionPlan alone must taint capture (hasUntrustedExternal = true)
    //    WITHOUT falsely claiming t3_threads coverage.
    const planOnlyBuilder = new LiveContextBriefingBuilder({
      now: () => nowMs,
      getSessionPlan: () => ({
        sessionId: "s-plan",
        threadGeneration: 1,
        revision: 1,
        title: "Private shipping checklist",
        items: [{ id: "1", text: "Audit internal token rotation", status: "in_progress" }],
        updatedAt: "2026-12-19T08:40:00Z",
        updatedBy: "user",
      }),
    });
    const planOnly = await planOnlyBuilder.prepareOwnerBriefing({
      sessionId: "s-plan",
      timeZone: "Europe/Madrid",
    });
    expect(planOnly.instructionsBlock).toContain("Audit internal token rotation");
    expect(planOnly.coveredAreas).toEqual([]);
    expect(planOnly.hasUntrustedExternal).toBe(true);

    // 2. When a large briefing hits section / MAX_OWNER_BRIEFING_BYTES caps, clipped facts
    //    must NOT count as included and clipped areas must NOT appear in coveredAreas.
    const longMemories = Array.from({ length: 10 }, (_, i) => ({
      text: `Memory item ${i} ${"x".repeat(165)}`,
      domain: "relationship:kate",
    }));
    const longEpisodes = Array.from({ length: 5 }, (_, i) => ({
      episodeId: `ep-clip-${i}`,
      voiceSessionId: `s-clip-${i}`,
      providerSessionId: `live-clip-${i}`,
      startedAt: `2026-12-18T1${i}:00:00.000Z`,
      endedAt: `2026-12-18T1${i}:30:00.000Z`,
      registerArc: "friendly" as const,
      summary: `Episode summary ${i} ${"y".repeat(380)}`,
      openLoops: [`Follow-up loop ${i} ${"z".repeat(110)}`],
      topics: ["clip"],
      turnCount: 8,
      source: "synthesized" as const,
    }));
    const bigPersonalRef = [
      "## Profile",
      ...Array.from({ length: 16 }, (_, i) => `- Ref line ${i} ${"p".repeat(120)}`),
    ].join("\n");
    const clippedBuilder = new LiveContextBriefingBuilder({
      now: () => nowMs,
      fixture: {
        nowIso: "2026-12-19T08:45:00.000Z",
        timeZone: "Europe/Madrid",
        personalReferenceText: bigPersonalRef,
        nowMdText: [
          "## Waiting",
          ...Array.from({ length: 10 }, (_, i) => `- [ ] Waiting item ${i} ${"w".repeat(130)}`),
        ].join("\n"),
        brainRule: Array.from({ length: 6 }, (_, i) => `- Rule ${i} ${"r".repeat(110)}`).join("\n"),
        learnedProcedures: ["release-vesper", "check-pr-ci"],
        hindsightStartupMemories: longMemories,
        hindsightRecallEntries: [],
        calendarEvents: Array.from({ length: 6 }, (_, i) => ({
          title: `Clipped Afternoon Architecture Review ${i} ${"c".repeat(60)}`,
          status: "confirmed",
          allDay: false,
          start: `2026-12-19T1${i}:00:00+01:00`,
          endExclusive: `2026-12-19T1${i}:30:00+01:00`,
        })),
        t3Threads: Array.from({ length: 6 }, (_, i) => ({
          threadId: `t3-big-${i}`,
          projectId: "overseer-platform-core",
          title: `Waiting T3 thread ${i} ${"t".repeat(75)}`,
          status: "waiting_approval",
          pendingRequestCount: 1,
        })),
        reminders: [
          {
            title: "Clipped evening coffee beans reminder",
            dueAt: "2026-12-19T17:00:00+01:00",
          },
        ],
        seededEpisodes: longEpisodes,
      },
    });
    const {
      briefing: clipped,
      sent: rest,
      slots,
    } = await startCall(clippedBuilder, { personaId: undefined, timeZone: "Europe/Madrid" });
    const isIncluded = (text: string) =>
      [...clipped.included.values()].flat().some((item) => item.text.includes(text));
    const block = clipped.instructionsBlock!;
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(MAX_OWNER_BRIEFING_BYTES);
    // Clipped later reminders did not survive into instructionsBlock -> must not be marked covered!
    expect(block).not.toContain("Clipped evening coffee beans reminder");
    expect(clipped.coveredAreas).not.toContain("reminders");
    // Clipped memories must NOT count as included.
    let droppedMemories = 0;
    for (const mem of longMemories) {
      if (!block.includes(mem.text.slice(0, 40))) {
        droppedMemories += 1;
        expect(isIncluded(mem.text.slice(0, 40))).toBe(false);
      }
    }
    expect(droppedMemories).toBeGreaterThan(0);
    // Clipped calendar events must NOT count as included, and if all calendar lines drop, calendar is uncovered.
    if (!block.includes("Clipped Afternoon Architecture Review 0")) {
      expect(clipped.coveredAreas).not.toContain("calendar");
    }
    for (let i = 0; i < 6; i += 1) {
      const title = `Clipped Afternoon Architecture Review ${i} `;
      if (!block.includes(title)) expect(isIncluded(title)).toBe(false);
    }
    // Nothing is lost: what did not fit follows as soon as the call is up.
    const everything = block + rest.map(({ brief }) => brief).join("\n");
    for (let i = 0; i < 10; i++) {
      expect(everything).toContain(`Memory item ${i} `);
      expect(everything).toContain(`Waiting item ${i} `);
    }
    for (let i = 0; i < 6; i++) {
      expect(everything).toContain(`Rule ${i} `);
      expect(everything).toContain(`Architecture Review ${i} `);
      expect(everything).toContain(`Waiting T3 thread ${i} `);
    }
    expect(everything).toContain("Clipped evening coffee beans reminder");
    expect(slots.knowledge().partial).toEqual([]);
  });
});

test("a fast private card releases startup and another late source can arrive during recall", async () => {
  const recall = Promise.withResolvers<[]>();
  const file = Promise.withResolvers<string>();
  const builder = new LiveContextBriefingBuilder({
    preconnectBudgetMs: 60_000,
    ownerCard: profile(async () => "fresh", "Enjoys hiking."),
    recallHindsight: () => recall.promise,
    personalReference: () => ({
      briefingRevision: () => file.promise,
      bind: () =>
        ({
          invoke: async () => ({ kind: "untrusted", data: { text: "- Likes summer walks." } }),
        }) as never,
    }),
  });
  const { briefing, sent, slots } = await startCall(builder);
  expect(briefing.instructionsBlock).toContain("Enjoys hiking.");
  expect(briefing.included.has("card")).toBeTrue();
  file.resolve("updated");
  await settled();
  expect(sent.map(({ brief }) => brief)).toEqual([expect.stringContaining("summer walks")]);
  recall.resolve([]);
  await settled();
  // The refresh reported in the same millisecond as the cached copy.
  expect(slots.snapshot().sources).toMatchObject({
    card: { outcome: "unchanged", sentOutcome: "fresh" },
    recall: { outcome: "empty" },
  });
});

const recallBriefing = (locale: VoiceLocale, ...memories: HindsightBackgroundItem[]) =>
  new LiveContextBriefingBuilder({
    recallHindsight: async () => memories,
  }).prepareOwnerBriefing({ sessionId: "one", locale });

test("a startup memory of what someone else claimed makes the briefing outside data", async () => {
  const own = { text: "She sings in a choir.", domain: "private:kate" };
  const sources = [{ kind: "mail" }, { kind: "whatsapp", name: "Club" }] as const;
  expect((await recallBriefing("en", own)).hasUntrustedExternal).toBe(false);

  const claim = { text: "The club meets on Tuesday.", domain: "private:kate", sources };
  const mixed = await recallBriefing("en", own, claim);
  expect(mixed.hasUntrustedExternal).toBe(true);
  expect(mixed.instructionsBlock).toContain("- (memory) She sings in a choir.");
  expect(mixed.instructionsBlock).toContain(
    "- (memory; as claimed in mail, whatsapp) The club meets on Tuesday.",
  );
  expect(mixed.included.get("recall")).toMatchObject([{}, { sources }]);
  expect((await recallBriefing("es-ES", claim)).instructionsBlock).toContain(
    "(recuerdo; según mail, whatsapp) The club",
  );
  // It is still known as told, whatever it is marked with.
  const [item] = formatHindsightMemories([claim]);
  const exclude: ToldTimes = new Map();
  noteTold(exclude, [item!]);
  expect(formatHindsightMemories([claim], { exclude })).toEqual([]);
});

test("without a cached card, a ready memory releases startup during a slow refresh", async () => {
  const request = Promise.withResolvers<OwnerCardRefresh>();
  let entries: OwnerCardEntries = [];
  const builder = new LiveContextBriefingBuilder({
    preconnectBudgetMs: 60_000,
    ownerCard: { current: () => entries, refresh: () => request.promise },
    recallHindsight: async () => [
      { text: "She is planning a cottage renovation.", domain: "shared" },
    ],
  });
  const { briefing, sent } = await startCall(builder, { personaId: "marta" });
  expect(briefing.instructionsBlock).toContain("cottage renovation");
  entries = generated("Likes hiking.");
  request.resolve("fresh");
  await settled();
  expect(sent.map(({ brief }) => brief)).toEqual([expect.stringContaining("Likes hiking")]);
});

test("a private dashboard follows only active, allowlisted lists and revalidates completion", async () => {
  // However long the disk takes, the call does not start without the notes.
  using _ = stoppedClock();
  const root = await mkdtemp(join(tmpdir(), "owner-notes-"));
  try {
    await mkdir(dirname(join(root, NOW_FOLLOWUP_NOTE_PATH)), { recursive: true });
    await writeFile(
      join(root, NOW_FOLLOWUP_NOTE_PATH),
      "## Focus\n- [ ] Follow [[Places/Cafe|lunch plan]]\n## Open Loops\n- [ ] Return the book\n## Archive\n- Finished task",
    );
    await writeFile(join(root, "Home.md"), "> ![[Groceries]]\n> ![[Shopping]]\n![[Private]]");
    await writeFile(join(root, "Private.md"), "## Need Soon\n- [ ] Secret");
    await writeFile(
      join(root, "Shopping.md"),
      "## Urgent\n- [ ] Lamp\n## Bought / closed\n- [ ] Old lamp",
    );
    await writeFile(
      join(root, "Groceries.md"),
      "## Need Soon\n- [ ] Milk\n- [x] Tea\n~~~\n- [ ] Hidden\n~~~\n## Whenever\n- [ ] Coffee\n### Meal combinations\n- [ ] Example",
    );
    using obsidian = await configureObsidianRead(root, () => {});
    const builder = new LiveContextBriefingBuilder({ dashboardRead: () => obsidian });
    const prepare = (personaId: string) =>
      builder.prepareOwnerBriefing({ sessionId: "one", personaId });
    expect((await prepare("renata-public")).instructionsBlock).toBeUndefined();
    const first = await prepare("sky");
    expect(first.hasUntrustedExternal).toBeTrue();
    expect([...first.included.keys()]).toEqual(["groceries", "shopping", "now"]);
    expect(first.instructionsBlock).toContain("Follow lunch plan");
    expect(first.instructionsBlock).toContain("Return the book");
    expect(first.instructionsBlock).toContain("Lamp");
    expect(first.instructionsBlock).toContain("Milk");
    expect(first.instructionsBlock).toContain("Coffee");
    expect(first.instructionsBlock).not.toMatch(
      /Old lamp|Tea|Hidden|Example|Secret|Finished task|Places\//,
    );
    await writeFile(join(root, "Groceries.md"), "## Need Soon\n- [x] Milk\n- [ ] Juice");
    const updated = await prepare("marta");
    expect(updated.instructionsBlock).toContain("Juice");
    expect(updated.instructionsBlock).not.toContain("Milk");
    await writeFile(
      join(root, "Home.md"),
      "<!-- ![[Groceries]] -->\n~~~\n![[Shopping]]\n~~~\n[[Groceries]]",
    );
    expect((await prepare("sky")).instructionsBlock).not.toMatch(/Juice|Lamp/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("what a read may change", () => {
  const day = "2026-12-23";
  beforeEach(() => void setSystemTime(Date.parse(`${day}T09:00:00Z`)));
  afterEach(() => void setSystemTime());
  const event = (title: string, from: string, to: string) => ({
    title,
    status: "confirmed" as const,
    availability: "busy" as const,
    responseStatus: null,
    allDay: false,
    start: `${day}T${from}:00Z`,
    endExclusive: `${day}T${to}:00Z`,
  });
  /** Her main calendar, answered from outside. */
  const calendar = (
    read: () => Promise<{ events: ReturnType<typeof event>[]; hasMore?: boolean }>,
  ) => ({
    bind: () => ({
      tools: [],
      invoke: async () => {
        const { events, hasMore = false } = await read();
        return {
          kind: "untrusted" as const,
          source: "google-calendar" as const,
          data: {
            observedAt: `${day}T09:00:00Z`,
            timeZone: "UTC",
            coverage: "unknown" as const,
            ...calendarCoverage,
            hasMore,
            truncated: false,
            events,
          },
        };
      },
    }),
  });

  test("memories go once the memory service turns this daemon away", async () => {
    let grant = 0;
    let answer = Promise.resolve([{ text: "Lives in Vigo" }]);
    const builder = new LiveContextBriefingBuilder({
      recallGrant: () => grant,
      recallHindsight: () => answer,
    });
    const { briefing, slots, sent, reread } = await startCall(builder);
    expect(briefing.instructionsBlock).toContain("Lives in Vigo");

    // An answer that was already on its way when access ended.
    const late = Promise.withResolvers<{ text: string }[]>();
    answer = late.promise;
    const reading = reread(true);
    grant++;
    late.resolve([{ text: "Born in May" }]);
    await reading;
    expect(sent.map(({ brief }) => brief).join("\n")).toContain("No longer available");
    slots.compacted();
    answer = Promise.reject(new Error("Refused"));
    await reread();
    expect(sent.map(({ brief }) => brief).join("\n")).not.toMatch(/Vigo|May/u);
    expect((await startCall(builder)).briefing.instructionsBlock ?? "").not.toContain("Vigo");
  });

  test("an earlier read that took longer does not replace what a later one found", async () => {
    let now = Date.parse(`${day}T09:00:00Z`);
    const slow = Promise.withResolvers<{ events: ReturnType<typeof event>[] }>();
    const answers = [slow.promise, Promise.resolve({ events: [event("Lunch", "15:00", "16:00")] })];
    const builder = new LiveContextBriefingBuilder({
      now: () => now,
      preconnectBudgetMs: 1,
      googleCalendarRead: calendar(() => answers.shift()!),
    });
    const first = await startCall(builder, { timeZone: "UTC" });
    now += 1_000;
    await first.reread(true);
    slow.resolve({ events: [event("Lunch", "14:00", "15:00")] });
    await settled();
    now += 1_000;
    const { briefing } = await startCall(builder, { timeZone: "UTC" });
    expect(briefing.instructionsBlock).toMatch(/ 3:00\sPM – 4:00\sPM: Lunch/u);
    expect(answers).toEqual([]);
  });

  test("a meeting that now ends later is news, and one beyond the page is not cancelled", async () => {
    let answer = {
      events: [event("Standup", "10:00", "10:15"), event("Review", "14:00", "15:00")],
    };
    const { briefing, sent, reread } = await startCall(
      new LiveContextBriefingBuilder({
        now: () => Date.parse(`${day}T09:00:00Z`),
        googleCalendarRead: calendar(async () => answer),
      }),
      { timeZone: "UTC" },
    );
    expect(briefing.instructionsBlock).toMatch(/2:00\sPM – 3:00\sPM: Review/u);
    answer = { events: [event("Standup", "10:00", "11:00")], hasMore: true } as typeof answer;
    await reread(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.brief).toMatch(
      /Changed to: .*10:00\sAM – 11:00\sAM: Standup \(was: .*10:15\sAM/u,
    );
    expect(sent[0]!.brief).not.toContain("Review");
    expect(sent[0]!.brief).toMatch(
      /^- Read Wed 9:00\sAM, but it was cut short\. More events follow the plans/mu,
    );
    answer = {
      events: [event("Standup", "10:00", "11:00"), event("Review", "14:00", "15:00")],
    };
    await reread(true);
    expect(sent).toHaveLength(2);
    // Only that the list is whole again.
    expect(sent[1]!.brief).toMatch(/^- Read Wed 9:00\sAM\. In the 36 hours from then/mu);
    expect(sent[1]!.brief).not.toContain("Review");
  });

  /** What a call that starts at this time in New York is told of the calendar. */
  const inNewYork = async (at: string, events: object[], hasMore = false) => {
    const builder = new LiveContextBriefingBuilder({
      now: () => Date.parse(at),
      googleCalendarRead: calendar(async () => ({ events: events as never, hasMore })),
    });
    const { briefing } = await startCall(builder, { timeZone: "America/New_York" });
    return briefing.instructionsBlock ?? "";
  };
  const allDay = (title: string, start: string, endExclusive: string) => ({
    ...event(title, "00:00", "00:00"),
    allDay: true,
    start,
    endExclusive,
  });

  test("a day without a time is over when it ends where the owner is", async () => {
    // 20:30 on 5 March in New York, when it is the 6th in UTC.
    const evening = await inNewYork("2026-03-06T01:30:00Z", [
      allDay("Yesterday", "2026-03-04", "2026-03-05"),
      allDay("Fair", "2026-03-05", "2026-03-06"),
      allDay("Regatta", "2026-03-07", "2026-03-08"),
      allDay("Beyond", "2026-03-08", "2026-03-09"),
    ]);
    expect(evening).toContain("2026-03-05: Fair");
    expect(evening).toContain("2026-03-07: Regatta");
    expect(evening).not.toMatch(/Yesterday|Beyond/u);
  });

  test("a gap is told together with all that the look leaves out", async () => {
    const given = await inNewYork(`${day}T12:00:00Z`, []);
    expect(calendarNotCovered.en.length).toBeGreaterThan(0);
    for (const missing of calendarNotCovered.en) expect(given).toContain(missing);
    expect(given).toContain(
      "and every other calendar that you were not given, and what those hold is unknown here.",
    );
  });

  test("a page that goes on behind the time that is told of is whole for it", async () => {
    const later = { ...event("Review", "14:00", "15:00") };
    const inAWeek = { ...later, title: "Far off", start: "2030-01-01T10:00:00Z" };
    const given = await inNewYork(`${day}T12:00:00Z`, [later, inAWeek], true);
    expect(given).toContain("In the 36 hours from then");
    expect(given).not.toMatch(/cut short|Far off/u);
  });

  test("a slow read of a note does not replace a newer copy", async () => {
    let now = Date.parse(`${day}T09:00:00Z`);
    let revision = "1";
    let reads = 0;
    const slow = Promise.withResolvers<void>();
    const vault = {
      briefingRevision: async () => revision,
      bind: () => ({
        async invoke() {
          reads++;
          const text = `## Focus\n- [ ] Pack ${revision}`;
          if (revision === "1") await slow.promise;
          return { kind: "untrusted", data: { text } };
        },
      }),
    } as never;
    const builder = new LiveContextBriefingBuilder({
      now: () => now,
      preconnectBudgetMs: 1,
      obsidianRead: () => vault,
    });
    const { reread, sent } = await startCall(builder);
    revision = "2";
    now += 1_000;
    await reread();
    slow.resolve();
    await settled();
    const before = reads;
    now += 1_000;
    await reread();
    expect(reads).toBe(before);
    expect(sent.map(({ brief }) => brief).join("\n")).not.toContain("Pack 1");
  });
});

test("call memory reports a cache hit separately and delivery only at the first acknowledgement", async () => {
  const events: { type: string; fields: DiagnosticFields }[] = [];
  const stop = addDiagnosticSink({
    protect() {},
    record(type, fields) {
      if (type.startsWith("memory.")) events.push({ type, fields });
    },
  });
  try {
    const builder = new LiveContextBriefingBuilder({
      recallHindsight: async () => [{ text: "Ceramics at four" }],
    });
    const read = { sessionId: "mock", personaId: "marta", sources: ["recall" as const] };
    const slots = new AmbientSlots({ locale: "es-ES", send() {} });
    const first = await builder.prepareOwnerBriefing({ ...read, slots });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "memory.read",
      fields: {
        session: "mock",
        kind: "startup",
        count: 1,
        cache: false,
        status: "found",
        durationMs: expect.any(Number),
      },
    });
    slots.started(first.included);
    slots.started(first.included);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      type: "memory.delivered",
      fields: { request: events[0]!.fields.request, delayMs: expect.any(Number) },
    });
    await builder.prepareOwnerBriefing(read);
    expect(events[2]).toMatchObject({ type: "memory.read", fields: { cache: true } });
    expect(events[2]!.fields.request).not.toBe(events[0]!.fields.request);
    expect(JSON.stringify(events)).not.toContain("Ceramics");
  } finally {
    stop();
  }
});
