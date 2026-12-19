import { describe, expect, test } from "bun:test";
import {
  formatHindsightMemories,
  LiveContextBriefingBuilder,
  MAX_OWNER_BRIEFING_BYTES,
  matchFixtureHindsightRecall,
  normalizeBriefFingerprint,
  summarizeNowFollowups,
  summarizePersonalReference,
  type LiveContextFixture,
} from "./live-context-briefing.ts";

describe("owner Live startup briefing", () => {
  test("scrubs forbidden sections from Personal Reference and parses only open Now.md bullets", () => {
    const refLines = summarizePersonalReference(`
# Personal Reference
## Profile
- Name: Bex, principal engineer working on Brave and Overseer.
- Partner: Inma.
## Banking
- IBAN: ES9121000418450200051332
## Vaultwarden
- Master password hint: never share
## Preferences
- Prefers direct pushback over polite hedging.
`);
    const joinedRef = refLines.join("\n");
    expect(joinedRef).toContain("Brave and Overseer");
    expect(joinedRef).toContain("Prefers direct pushback");
    expect(joinedRef).not.toContain("ES9121000418450200051332");
    expect(joinedRef).not.toContain("Master password");

    const nowLines = summarizeNowFollowups(`
# Now
## Needs review
- [x] Already finished item
- [ ] Review PR #291 for Overseer context briefing
## Assistant Tasks
- Prepare Mary-as-Bex voice eval scene
## Waiting
- Waiting on Vesper backup verification
## Random Archive
- Should not be included
`);
    const joinedNow = nowLines.join("\n");
    expect(joinedNow).toContain("[Needs review] Review PR #291");
    expect(joinedNow).toContain("[Assistant Tasks] Prepare Mary-as-Bex");
    expect(joinedNow).toContain("[Waiting] Waiting on Vesper backup");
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
              hasMore: false,
              truncated: false,
              events: [
                {
                  title: "Brave Architecture Sync",
                  status: "confirmed" as const,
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

    const briefing = await builder.prepareOwnerBriefing({
      sessionId: "s-live",
      timeZone: "Europe/Madrid",
      locale: "en",
    });

    expect(briefing.instructionsBlock).toBeDefined();
    expect(Buffer.byteLength(briefing.instructionsBlock!, "utf8")).toBeLessThanOrEqual(
      MAX_OWNER_BRIEFING_BYTES,
    );
    const block = briefing.instructionsBlock!;
    expect(block).toContain("[overseer_owner_briefing as_of=call_start untrusted_data=true]");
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
    expect(await briefing.lateBriefs).toEqual([]);
  });

  test("does not block startup on slow async sources and delivers them via lateBriefs with owner_memory trust", async () => {
    const builder = new LiveContextBriefingBuilder({
      preconnectBudgetMs: 25,
      recallHindsight: async () => {
        await Bun.sleep(60);
        return [{ text: "Bex loves oat-milk cortados at Toma Cafe.", domain: "private:kate" }];
      },
    });

    const started = Date.now();
    const briefing = await builder.prepareOwnerBriefing({
      sessionId: "s-slow",
      timeZone: "Europe/Madrid",
    });
    expect(Date.now() - started).toBeLessThan(150);
    expect(briefing.instructionsBlock).toBeUndefined();
    expect(briefing.hasUntrustedExternal).toBe(false);

    const late = await briefing.lateBriefs;
    expect(late).toHaveLength(1);
    expect(late[0]!.trust).toBe("owner_memory");
    expect(late[0]!.brief).toContain("Toma Cafe");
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
    const seen = new Set(formatted.map((line) => normalizeBriefFingerprint(line)));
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

    expect(briefing.instructionsBlock).toContain("Hora actual:");
    expect(briefing.instructionsBlock).toContain("Sobre Bex y vuestra relación:");
    expect(briefing.instructionsBlock).toContain("Llamadas recientes e hilos abiertos");
    expect(briefing.instructionsBlock).toContain("Esperando por Bex (prioridad máxima");
    expect(briefing.instructionsBlock).toContain("esperando aprobación/respuesta");
    expect(briefing.instructionsBlock).not.toContain("Current time:");
    expect(briefing.instructionsBlock).not.toContain("Waiting on Bex");
    expect(briefing.greetingHint).toContain("por la mañana");
    expect(briefing.greetingHint).toContain("hace 10 h");
    expect(briefing.greetingHint).toContain("sonaba cansada o agobiada");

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

  test("marks Obsidian/Now.md/T3 as untrusted in startup and lateBriefs, splits coveredAreas, and isolates empty fixture arrays from live backends", async () => {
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
                hasMore: false,
                truncated: false,
                events: [
                  {
                    title: "Live meeting",
                    status: "confirmed" as const,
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
    expect(isolatedBriefing.coveredAreas).toEqual(["reminders"]);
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
    const slowBriefing = await slowPersonal.prepareOwnerBriefing({ sessionId: "s-slow-personal" });
    const late = await slowBriefing.lateBriefs;
    expect(late).toHaveLength(2);
    expect(late.every((entry) => entry.trust === "untrusted")).toBe(true);
  });
});
