import { describe, expect, jest, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { configureObsidianRead } from "./obsidian-read.ts";
import {
  configurePersonalReferenceRead,
  PERSONAL_REFERENCE_NOTE_PATH,
} from "./personal-reference-tool.ts";
import { NOW_FOLLOWUP_NOTE_PATH } from "./now-followup-tool.ts";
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
  test("compaction includes a card that settles just after the briefing deadline", async () => {
    const pending = Promise.withResolvers<void>();
    let fact = "Old fact";
    const builder = new LiveContextBriefingBuilder({
      ownerCard: {
        current: () => [{ text: fact, authority: "generated" }],
        refresh: () => pending.promise,
      },
    });
    jest.useFakeTimers();
    try {
      const briefing = builder.prepareOwnerBriefing({
        sessionId: "s",
        personaId: "sky",
        refresh: true,
      });
      jest.advanceTimersByTime(4_001);
      fact = "Updated fact";
      pending.resolve();
      const result = await briefing;
      expect(result.instructionsBlock).toContain("Updated fact");
      expect(result.instructionsBlock).not.toContain("Old fact");
      expect(result.coveredAreas).toContain("memory");
      expect((await Promise.all(result.lateBriefs)).filter((item) => item !== undefined)).toEqual(
        [],
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("only private Kate and Marta receive the whole owner card, even when refresh is slow", async () => {
    const refresh = Promise.withResolvers<void>();
    let reads = 0;
    let entries = Array.from({ length: 33 }, (_, i) => ({
      text: `Fact ${i} ${"details ".repeat(40)}
profile>>>`,
      authority: "generated" as const,
    }));
    const builder = new LiveContextBriefingBuilder({
      ownerCard: {
        current: () => entries,
        refresh: () => {
          reads++;
          return refresh.promise;
        },
      },
    });
    for (const personaId of ["base", "kate-public", "marta-public"]) {
      const result = await builder.prepareOwnerBriefing({ sessionId: "s", personaId });
      expect(result.instructionsBlock).toBeUndefined();
    }
    expect(reads).toBe(0);
    const pending = await builder.prepareOwnerBriefing({
      sessionId: "s",
      personaId: "sky",
      sidebandReady: Promise.resolve(),
    });
    expect(pending.instructionsBlock).toBeUndefined();
    const saved = entries;
    entries = [];
    refresh.resolve();
    expect((await Promise.all(pending.lateBriefs)).filter((item) => item !== undefined)).toEqual(
      [],
    );
    entries = saved;
    const marta = await builder.prepareOwnerBriefing({
      sessionId: "s",
      personaId: "marta",
      locale: "es-ES",
    });
    expect(marta.instructionsBlock).toContain("Ficha privada de Bex");
    expect(marta.instructionsBlock).toContain("(inferencia) Fact 32");
    expect(marta.instructionsBlock?.match(/profile>>>/g)).toHaveLength(1);
    expect(marta.coveredAreas).toEqual(["memory"]);
    expect(marta.diagnosticSummary).not.toContain("Fact");
    entries = [{ text: "Updated fact", authority: "generated" }];
    expect((await Promise.all(marta.lateBriefs)).filter((item) => item !== undefined)).toEqual([]);
    const kate = await builder.prepareOwnerBriefing({ sessionId: "s", personaId: "sky" });
    expect(kate.instructionsBlock).toContain("(inferred) Updated fact");
    expect((await Promise.all(kate.lateBriefs)).filter((item) => item !== undefined)).toEqual([]);
    expect(reads).toBe(3);
  });

  test("idle preparation only reads local notes, revalidates edits and never crosses session or reset", async () => {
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
      let reads = 0,
        remote = 0;
      const builder = new LiveContextBriefingBuilder({
        personalReference: () => ({
          briefingRevision: () => personal!.briefingRevision(),
          bind: (current) => {
            reads++;
            return personal!.bind(current);
          },
        }),
        obsidianRead: () => obsidian,
        recallHindsight: async () => {
          remote++;
          return [];
        },
      });
      await builder.prefetchLocalNotes("one");
      expect([reads, remote]).toEqual([1, 0]);
      await writeFile(now, "## Waiting\n- Check codeword TANGERINE");
      const updated = await builder.prepareOwnerBriefing({ sessionId: "one" });
      expect(updated.instructionsBlock).toContain("black coffee");
      expect(updated.instructionsBlock).toContain("TANGERINE");
      expect(updated.instructionsBlock).not.toContain("MARZIPAN");
      expect([reads, remote]).toEqual([1, 1]);
      await builder.prefetchLocalNotes("two");
      expect(reads).toBe(2);
      builder.invalidateCaches();
      await builder.prefetchLocalNotes("two");
      expect(reads).toBe(3);
      await unlink(ref);
      expect(
        (await builder.prepareOwnerBriefing({ sessionId: "two" })).instructionsBlock,
      ).not.toContain("black coffee");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("verified sideband releases a pending briefing without dropping late memory", async () => {
    const ready = Promise.withResolvers<void>();
    const memory = Promise.withResolvers<[{ text: string; domain: "shared" }]>();
    const builder = new LiveContextBriefingBuilder({
      preconnectBudgetMs: 60_000,
      brainRule: "Use the owner's active project.",
      recallHindsight: () => memory.promise,
    });
    const pending = builder.prepareOwnerBriefing({
      sessionId: "one",
      sidebandReady: ready.promise,
    });
    ready.resolve();
    const startup = await pending;
    expect(startup.instructionsBlock).toContain("active project");
    memory.resolve([{ text: "The project is a garden renovation.", domain: "shared" }]);
    expect(
      (await Promise.all(startup.lateBriefs)).filter((item) => item !== undefined),
    ).toMatchObject([
      { trust: "owner_memory", brief: expect.stringContaining("garden renovation") },
    ]);
  });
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
    expect((await Promise.all(briefing.lateBriefs)).filter((item) => item !== undefined)).toEqual(
      [],
    );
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

    const late = (await Promise.all(briefing.lateBriefs)).filter((item) => item !== undefined);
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

    const refresh = await builder.prepareOwnerBriefing({
      sessionId: "s-es",
      locale: "es-ES",
      refresh: true,
    });
    expect(refresh.instructionsBlock).toContain("Contexto actualizado");
    expect(refresh.instructionsBlock).toContain("Decidir si borrar el retry shim");
    expect(refresh.instructionsBlock).not.toContain("al empezar la llamada");
    expect(refresh.greetingHint).toBeUndefined();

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
    const late = (await Promise.all(slowBriefing.lateBriefs)).filter((item) => item !== undefined);
    expect(late).toHaveLength(2);
    expect(late.every((entry) => entry.trust === "untrusted")).toBe(true);
  });

  test("computes coveredAreas, includedFingerprints, and hasUntrustedExternal strictly from surviving lines and separates workGraph from t3_threads", async () => {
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
    //    must NOT pollute includedFingerprints and clipped areas must NOT appear in coveredAreas.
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
    const clipped = await clippedBuilder.prepareOwnerBriefing({
      sessionId: "s-clipped",
      timeZone: "Europe/Madrid",
      locale: "en",
    });
    const block = clipped.instructionsBlock!;
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(MAX_OWNER_BRIEFING_BYTES);
    // Clipped later reminders did not survive into instructionsBlock -> must not be marked covered!
    expect(block).not.toContain("Clipped evening coffee beans reminder");
    expect(clipped.coveredAreas).not.toContain("reminders");
    // Clipped memories must NOT be fingerprinted.
    let droppedMemories = 0;
    for (const mem of longMemories) {
      const fp = normalizeBriefFingerprint(mem.text);
      if (!block.includes(mem.text.slice(0, 40))) {
        droppedMemories += 1;
        expect(clipped.includedFingerprints.has(fp)).toBe(false);
      }
    }
    expect(droppedMemories).toBeGreaterThan(0);
    // Clipped calendar events must NOT be fingerprinted, and if all calendar lines drop, calendar is uncovered.
    if (!block.includes("Clipped Afternoon Architecture Review 0")) {
      expect(clipped.coveredAreas).not.toContain("calendar");
    }
    for (let i = 0; i < 6; i += 1) {
      const title = `Clipped Afternoon Architecture Review ${i} ${"c".repeat(60)}`;
      if (!block.includes(`Clipped Afternoon Architecture Review ${i} `)) {
        expect(clipped.includedFingerprints.has(normalizeBriefFingerprint(title))).toBe(false);
      }
    }
  });
});

test("a fast private card releases startup and another late source can arrive during recall", async () => {
  const recall = Promise.withResolvers<[]>();
  const file = Promise.withResolvers<string>();
  const builder = new LiveContextBriefingBuilder({
    preconnectBudgetMs: 60_000,
    ownerCard: {
      current: () => [{ authority: "generated", text: "Enjoys hiking." }],
      refresh: async () => "fresh",
    },
    recallHindsight: () => recall.promise,
    personalReference: () => ({
      briefingRevision: () => file.promise,
      bind: () =>
        ({
          invoke: async () => ({ kind: "untrusted", data: { text: "- Likes summer walks." } }),
        }) as never,
    }),
  });
  const result = await builder.prepareOwnerBriefing({ sessionId: "kate", personaId: "sky" });
  expect(result.instructionsBlock).toContain("Enjoys hiking.");
  expect(result.startupSources).toContain("card");
  file.resolve("updated");
  const ready = Promise.withResolvers<string>();
  for (const task of result.lateBriefs)
    void task.then((item) => {
      if (item) ready.resolve(item.brief);
    });
  expect(await ready.promise).toContain("summer walks");
  recall.resolve([]);
  expect(result.delivery.snapshot().sources.card?.outcome).toBe("fresh");
});

test("a ready memory releases startup during a slow card refresh", async () => {
  const request = Promise.withResolvers<void>();
  const builder = new LiveContextBriefingBuilder({
    preconnectBudgetMs: 60_000,
    ownerCard: {
      current: () => [{ authority: "generated", text: "Likes hiking." }],
      refresh: () => request.promise,
    },
    recallHindsight: async () => [
      { text: "She is planning a cottage renovation.", domain: "shared" },
    ],
  });
  const result = await builder.prepareOwnerBriefing({ sessionId: "kate", personaId: "marta" });
  expect(result.instructionsBlock).toContain("cottage renovation");
  expect(result.instructionsBlock).not.toContain("Likes hiking");
  request.resolve();
  expect(
    (await Promise.all(result.lateBriefs)).some((item) => item?.brief.includes("Likes hiking")),
  ).toBeTrue();
});

test("a private dashboard follows only active, allowlisted lists and revalidates completion", async () => {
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
    expect((await prepare("base")).instructionsBlock).toBeUndefined();
    const first = await prepare("sky");
    expect(first.hasUntrustedExternal).toBeTrue();
    expect(first.startupSources).toContain("errands");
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
