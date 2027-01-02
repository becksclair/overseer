import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onOwnClock } from "@overseer/test-support/clock";
import {
  configureObsidianBusinessStore,
  DEFAULT_BUSINESSES_DIR,
  DEFAULT_PREFERENCES_DIR,
  OBSIDIAN_WRITE_AUTHORITY,
  type ObsidianBusinessStore,
} from "./obsidian-business.ts";
import {
  canAuthorizeStandingPreference,
  canVerifyVenueFact,
  priorityRankForSourceKind,
  runFastPreCallResearch,
  type PreCallResearchSources,
} from "./precall-research.ts";

const USUAL = { action: "transaction", useUsual: true } as const;

const tempDirs: string[] = [];

async function makeTempVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "overseer-precall-research-"));
  tempDirs.push(dir);
  await mkdir(join(dir, DEFAULT_BUSINESSES_DIR), { recursive: true });
  await mkdir(join(dir, DEFAULT_PREFERENCES_DIR), { recursive: true });
  return dir;
}

/** Runs it on a clock of its own, and says how many milliseconds of that clock it `took`. */
async function timed<T extends object>(work: () => Promise<T>) {
  return onOwnClock(async () => {
    const from = performance.now();
    const result = await work();
    return { ...result, took: performance.now() - from };
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildParallelMockSources(
  delays: { places: number; public_web: number; email: number; whatsapp: number },
  events: string[] = [],
): PreCallResearchSources {
  const answerAfter = async (ms: number, signal?: AbortSignal) => {
    events.push("start");
    await delay(ms, signal);
    events.push("end");
  };
  return {
    places: async (_q, sig) => {
      await answerAfter(delays.places, sig);
      return [
        {
          id: "pl-1",
          venueName: "Kebab Ejemplo",
          phoneNumber: "+34900333444",
          openingHours: "Daily 12:00-23:30",
          address: "Calle Ejemplo 10",
          snippet: "Kebab Ejemplo official listing",
          observedAt: "2026-12-19",
        },
      ];
    },
    public_web: async (_q, sig) => {
      await answerAfter(delays.public_web, sig);
      return [
        {
          id: "w-1",
          url: "https://directorio-uno.example.es/kebab-ejemplo",
          venueName: "Kebab Ejemplo",
          phoneNumber: "+34900333444",
          snippet: "Kebab Ejemplo telephone +34900333444",
          observedAt: "2026-12-18",
        },
        {
          id: "w-2",
          url: "https://guia-dos.example.com/kebab-ejemplo",
          venueName: "Kebab Ejemplo",
          phoneNumber: "+34900333444",
          snippet: "Kebab Ejemplo contact +34900333444",
          observedAt: "2026-12-18",
        },
      ];
    },
    email: async (_q, sig) => {
      await answerAfter(delays.email, sig);
      return [
        {
          id: "em-1",
          title: "Glovo receipt - Kebab Ejemplo",
          snippet: "Your Glovo order from Kebab Ejemplo: 1 chicken durum",
          orderDetails: "1 chicken durum, garlic sauce",
          phoneNumber: "+34900333555",
          observedAt: "2026-12-10",
        },
      ];
    },
    whatsapp: async (_q, sig) => {
      await answerAfter(delays.whatsapp, sig);
      return [
        {
          id: "wa-1",
          title: "Kebab Ejemplo chat",
          snippet: "Kebab Ejemplo: last order was 1 falafel durum",
          orderDetails: "1 falafel durum",
          observedAt: "2026-12-12",
        },
      ];
    },
  };
}

function buildSnippetOrderPair(emailDelay: number, whatsappDelay: number): PreCallResearchSources {
  return {
    email: async (_q, sig) => {
      await delay(emailDelay, sig);
      return [
        {
          id: "e1",
          title: "Kebab Ejemplo receipt",
          snippet: "Kebab Ejemplo email snippet",
          observedAt: "2026-12-18",
        },
      ];
    },
    whatsapp: async (_q, sig) => {
      await delay(whatsappDelay, sig);
      return [
        {
          id: "w1",
          title: "Kebab Ejemplo chat",
          snippet: "Kebab Ejemplo whatsapp snippet",
          observedAt: "2026-12-19",
        },
      ];
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const REMEMBERED = "[venue=Kebab Ejemplo | phone=+34900333444] They close on Mondays";
const unanswered = (sourceId: string) => ({ sourceId, reason: "It did not answer in time." });
const never = async (signal?: AbortSignal) => {
  await delay(3_600_000, signal);
  return [];
};
const researchWithMemory = (
  venueName: string | undefined,
  recall: (signal?: AbortSignal) => Promise<{ text: string }[]>,
  others: PreCallResearchSources = {},
) =>
  timed(() =>
    runFastPreCallResearch(
      { goal: "Order the usual", venueName, mandate: { action: "transaction" } },
      { sources: { hindsight: { recall: (_query, signal) => recall(signal) }, ...others } },
    ),
  );
const slowly = (ms: number) => async (signal?: AbortSignal) => {
  await delay(ms, signal);
  return [{ text: REMEMBERED }];
};

describe("runFastPreCallResearch", () => {
  test("Stage 0 fast path: known trusted Obsidian venue skips slow 3s Places/email/WhatsApp mocks and completes in <100ms", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Food, Dining & Delivery.md"),
      "# Food, Dining & Delivery\n- No raw onion on kebabs. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]\n",
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Standing Instructions.md"),
      "# Standing Instructions\n- Ask for ETA in minutes. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]\n",
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Repairs & Services.md"),
      "# Repairs & Services\n- UNRELATED_REPAIR_RULE\n",
    );

    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        category: "Food, Dining & Delivery",
        verifiedDetails: {
          phoneNumber: {
            value: "+34900333444",
            observedAt: "2026-12-15",
            verifiedBy: "owner_note",
          },
          usualOrder: {
            value: "1 chicken durum without onion, yogurt sauce",
            observedAt: "2026-12-15",
            verifiedBy: "owner",
          },
        },
      });

      let slowSourceCalls = 0;
      let synthesizerCalls = 0;
      const slowSources: PreCallResearchSources = {
        hindsight: {
          recall: async (_q, sig) => {
            slowSourceCalls += 1;
            await delay(3_000, sig);
            return [];
          },
        },
        places: async (_q, sig) => {
          slowSourceCalls += 1;
          await delay(3_000, sig);
          return [];
        },
        email: async (_q, sig) => {
          slowSourceCalls += 1;
          await delay(3_000, sig);
          return [];
        },
        whatsapp: async (_q, sig) => {
          slowSourceCalls += 1;
          await delay(3_000, sig);
          return [];
        },
      };

      const result = await runFastPreCallResearch(
        {
          goal: "Call Kebab Ejemplo and order the usual",
          venueName: "Kebab Ejemplo",
          mandate: USUAL,
        },
        {
          obsidianStore: store,
          sources: slowSources,
          scopedUnprivilegedSynthesizer: async () => {
            synthesizerCalls += 1;
            return { summary: "should never run on fast path" };
          },
          now: () => fixedNow,
        },
      );

      expect(result.shortCircuited).toBe(true);
      expect(result.stageReached).toBe(0);
      expect(slowSourceCalls).toBe(0);
      expect(synthesizerCalls).toBe(0);
      expect(result.sourcesSkipped).toEqual(["hindsight", "places", "email", "whatsapp"]);
      expect(result.phoneNumber?.value).toBe("+34900333444");
      expect(result.usualOrder?.value).toBe("1 chicken durum without onion, yogurt sauce");
      expect(result.loadedPreferencePaths).toEqual([
        `${DEFAULT_PREFERENCES_DIR}/Food, Dining & Delivery.md`,
        `${DEFAULT_PREFERENCES_DIR}/Standing Instructions.md`,
      ]);
      expect(JSON.stringify(result)).not.toContain("UNRELATED_REPAIR_RULE");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("Stage 1 parallel speedup: 4 mocked sources take as long as the slowest, not as long as all of them, with deterministic merge order independent of completion order", async () => {
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    // Run 1: all 4 sources ~150ms (places fastest, whatsapp slowest)
    const events: string[] = [];
    const runA = await timed(() =>
      runFastPreCallResearch(
        { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
        {
          sources: buildParallelMockSources(
            {
              places: 150,
              public_web: 155,
              email: 160,
              whatsapp: 165,
            },
            events,
          ),
          now: () => fixedNow,
        },
      ),
    );

    // Parallel proof: every source starts before any finishes, and together they take
    // as long as the slowest.
    expect(events.slice(0, 4)).toEqual(Array(4).fill("start"));
    expect(events).toHaveLength(8);
    expect(runA.took).toBeWithin(165, 175);
    expect(runA.stageReached).toBe(1);
    expect(runA.shortCircuited).toBe(false);
    expect(runA.sourcesConsulted).toEqual(["places", "public_web", "email", "whatsapp"]);

    // Run 2: completely reversed completion order (whatsapp fastest -> places slowest)
    const runB = await runFastPreCallResearch(
      { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
      {
        sources: buildParallelMockSources({
          places: 165,
          public_web: 160,
          email: 155,
          whatsapp: 150,
        }),
        now: () => fixedNow,
      },
    );

    // Deterministic merge order MUST be identical regardless of promise resolution order!
    expect(runA.phoneNumber?.value).toBe("+34900333444");
    expect(runA.phoneNumber?.provenance.sourceKind).toBe("places_independent_verification");
    expect(runB.phoneNumber?.value).toBe(runA.phoneNumber?.value);
    expect(runB.phoneNumber?.provenance.sourceKind).toBe(runA.phoneNumber?.provenance.sourceKind);

    const ranksA = runA.allFacts.map((f) => priorityRankForSourceKind(f.provenance.sourceKind));
    const sortedRanksA = ranksA.toSorted((a, b) => a - b);
    expect(ranksA).toEqual(sortedRanksA);

    expect(runB.allFacts.map((f) => `${f.provenance.sourceKind}:${f.value}`)).toEqual(
      runA.allFacts.map((f) => `${f.provenance.sourceKind}:${f.value}`),
    );

    // Email & WhatsApp order candidates stay `external_claim` and NEVER auto-promote to `usualOrder`!
    expect(runA.usualOrder).toBeUndefined();
    expect(runA.unverifiedOrderCandidates.map((c) => c.provenance.sourceKind)).toEqual([
      "email_external_claim",
      "whatsapp_external_claim",
    ]);
    for (const candidate of runA.unverifiedOrderCandidates) {
      expect(candidate.provenance.provenanceClass).toBe("external_claim");
      expect(canAuthorizeStandingPreference(candidate.provenance)).toBe(false);
    }
  });

  test("abort & timeout proof: hung source aborted cleanly by deadline without blocking ready sources, and early straggler cancel aborts unneeded slow sources", async () => {
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    // Case 1: Hung source aborted cleanly by perSourceTimeoutMs while fast source succeeds.
    let hungSourceAborted = false;
    const resTimeout = await timed(() =>
      runFastPreCallResearch(
        { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
        {
          perSourceTimeoutMs: 120,
          totalTimeoutMs: 8_000,
          sources: {
            places: async (_q, sig) => {
              await delay(20, sig);
              return [
                {
                  venueName: "Kebab Ejemplo",
                  phoneNumber: "+34900333444",
                  snippet: "Kebab Ejemplo",
                  observedAt: "2026-12-19",
                },
              ];
            },
            email: async (_q, sig) => {
              sig.addEventListener("abort", () => {
                hungSourceAborted = true;
              });
              await delay(10_000, sig);
              return [];
            },
          },
          now: () => fixedNow,
        },
      ),
    );

    expect(hungSourceAborted).toBe(true);
    expect(resTimeout.took).toBeWithin(120, 130);
    expect(resTimeout.phoneNumber?.value).toBe("+34900333444");
    expect(resTimeout.sourcesAborted).toContain("email");

    // Case 2: Early straggler cancellation when fast verified Places satisfies a non-usual call.
    let emailCancelledEarly = false;
    const resEarly = await timed(() =>
      runFastPreCallResearch(
        {
          goal: "Ask Taller Ficticio Norte if my car is ready",
          venueName: "Taller Ficticio Norte",
        },
        {
          perSourceTimeoutMs: 4_000,
          totalTimeoutMs: 8_000,
          earlyCancelStragglers: true,
          sources: {
            places: async (_q, sig) => {
              await delay(25, sig);
              return [
                {
                  venueName: "Taller Ficticio Norte",
                  phoneNumber: "+34900111222",
                  snippet: "Taller Ficticio Norte",
                  observedAt: "2026-12-19",
                },
              ];
            },
            email: async (_q, sig) => {
              sig.addEventListener("abort", () => {
                emailCancelledEarly = true;
              });
              await delay(4_000, sig);
              return [];
            },
          },
          now: () => fixedNow,
        },
      ),
    );

    expect(emailCancelledEarly).toBe(true);
    expect(resEarly.took).toBeWithin(25, 35);
    expect(resEarly.phoneNumber?.value).toBe("+34900111222");
    expect(resEarly.sourcesAborted).toContain("email");
  });

  describe("a memory that takes long", () => {
    test("is used when it answers, and nothing waits longer than that", async () => {
      const order: string[] = [];
      const recall = async (signal?: AbortSignal) => {
        const found = await slowly(10_800)(signal);
        order.push("memory answered");
        return found;
      };
      const result = await researchWithMemory("Kebab Ejemplo", recall, {
        places: async () => {
          order.push("places asked");
          return [];
        },
      });

      expect(JSON.stringify(result.allFacts)).toContain("They close on Mondays");
      expect(result.sourcesUnread).toEqual([]);
      expect(order).toEqual(["places asked", "memory answered"]);
      expect(result.took).toBeWithin(10_800, 10_810);
    });

    test("names the place that the others are then asked about", async () => {
      const asked: unknown[] = [];
      const result = await researchWithMemory(undefined, slowly(10_800), {
        places: async ({ venueName }) => {
          asked.push(venueName);
          return [];
        },
      });

      expect(asked).toEqual(["Kebab Ejemplo"]);
      expect(result.took).toBeWithin(10_800, 10_810);
    });

    test("is given up when it never answers, and the lookup is still good", async () => {
      const named = await researchWithMemory("Kebab Ejemplo", never);
      expect(named.took).toBeWithin(20_000, 20_010);
      expect(named.sourcesUnread).toEqual([unanswered("hindsight")]);
      expect(named.businessLookupBlocked).toBeUndefined();

      // The others come after it here, and one of them hangs too.
      const unnamed = await researchWithMemory(undefined, never, {
        places: (_query, signal) => never(signal),
      });
      expect(unnamed.took).toBeWithin(30_000, 30_020);
      expect(unnamed.sourcesUnread).toEqual([unanswered("hindsight"), unanswered("places")]);
      expect(unnamed.businessLookupBlocked).toBeUndefined();
    });

    test("leaves time for the notes before it and the other sources after it", async () => {
      const lateNotes = {
        lookupBusinessByNameOrPhone: () => delay(14_900),
        readScopedPreferences: async () => [],
      };
      const result = await timed(() =>
        runFastPreCallResearch(
          { goal: "Order the usual", mandate: { action: "transaction" } },
          {
            obsidianStore: lateNotes as unknown as ObsidianBusinessStore,
            sources: {
              hindsight: { recall: (_query, signal) => slowly(19_900)(signal) },
              places: async ({ venueName }, signal) => {
                await delay(9_900, signal);
                return [{ venueName, snippet: "Kebab Ejemplo", address: "Calle Ficticia 1" }];
              },
            },
          },
        ),
      );

      expect(result.took).toBeWithin(44_700, 44_730);
      expect(result.sourcesUnread).toEqual([]);
      expect(result.address?.value).toBe("Calle Ficticia 1");
      expect(result.businessLookupBlocked).toBeUndefined();
    });

    test("does not use up a shorter total", async () => {
      const result = await timed(() =>
        runFastPreCallResearch(
          { goal: "Ask about hours", venueName: "Kebab Ejemplo" },
          {
            totalTimeoutMs: 4_000,
            sources: { hindsight: { recall: (_q, signal) => never(signal) } },
          },
        ),
      );
      expect(result.took).toBeWithin(2_000, 2_010);
      expect(result.sourcesUnread).toEqual([unanswered("hindsight")]);
      expect(result.businessLookupBlocked).toBeUndefined();
    });

    test("does not give the other sources or the notes more time", async () => {
      const result = await researchWithMemory("Kebab Ejemplo", slowly(1_000), {
        places: (_query, signal) => never(signal),
      });
      expect(result.took).toBeWithin(10_000, 10_010);
      expect(result.sourcesUnread).toEqual([unanswered("places")]);

      const hung = { lookupBusinessByNameOrPhone: () => never() };
      const notes = await timed(() =>
        runFastPreCallResearch(
          { goal: "Ask about hours", venueName: "Kebab Ejemplo" },
          { obsidianStore: hung as unknown as ObsidianBusinessStore },
        ),
      );
      expect(notes.took).toBeWithin(15_000, 15_010);
      expect(notes.businessLookupBlocked).toBe("deadline");
    });
  });

  test("single web snippet stays external_claim while >= 2 independent venue-matching domains promote to independent_verification", async () => {
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    // Two subdomains on the SAME registrable domain (`a.ejemplo.com.es` & `b.ejemplo.com.es`) MUST NOT promote!
    const singleDomainRes = await runFastPreCallResearch(
      { goal: "Call Taller Ficticio Norte", venueName: "Taller Ficticio Norte" },
      {
        sources: {
          public_web: async () => [
            {
              url: "https://a.ejemplo.com.es/taller-ficticio-norte",
              venueName: "Taller Ficticio Norte",
              phoneNumber: "+34900111222",
              snippet: "Taller Ficticio Norte tel +34900111222",
              observedAt: "2026-12-19",
            },
            {
              url: "https://b.ejemplo.com.es/taller-ficticio-norte",
              venueName: "Taller Ficticio Norte",
              phoneNumber: "+34900111222",
              snippet: "Taller Ficticio Norte tel +34900111222",
              observedAt: "2026-12-19",
            },
          ],
        },
        now: () => fixedNow,
      },
    );

    expect(singleDomainRes.phoneNumber).toBeUndefined();
    expect(singleDomainRes.unverifiedPhoneCandidates).toHaveLength(1);
    expect(singleDomainRes.unverifiedPhoneCandidates[0]?.provenance.provenanceClass).toBe(
      "external_claim",
    );
    expect(singleDomainRes.unverifiedPhoneCandidates[0]?.provenance.sourceKind).toBe(
      "single_web_external_claim",
    );

    // >= 2 distinct independent registrable domains matching the venue PROMOTE to `independent_verification`!
    const multiDomainRes = await runFastPreCallResearch(
      { goal: "Call Taller Ficticio Norte", venueName: "Taller Ficticio Norte" },
      {
        sources: {
          public_web: async () => [
            {
              url: "https://directorio-alfa.example.es/taller-ficticio-norte",
              venueName: "Taller Ficticio Norte",
              phoneNumber: "+34900111222",
              snippet: "Taller Ficticio Norte contact +34900111222",
              observedAt: "2026-12-19",
            },
            {
              url: "https://paginas-beta.example.com/taller-ficticio-norte",
              venueName: "Taller Ficticio Norte",
              phoneNumber: "+34900111222",
              snippet: "Taller Ficticio Norte phone +34900111222",
              observedAt: "2026-12-18",
            },
          ],
        },
        now: () => fixedNow,
      },
    );

    expect(multiDomainRes.phoneNumber?.value).toBe("+34900111222");
    expect(multiDomainRes.phoneNumber?.provenance.provenanceClass).toBe("independent_verification");
    expect(multiDomainRes.phoneNumber?.provenance.sourceKind).toBe("multi_domain_web_verification");
    expect(canVerifyVenueFact(multiDomainRes.phoneNumber!.provenance)).toBe(true);
  });

  test("provenance conflicts, stale warnings, and scoped unprivileged synthesizer receive strictly scrubbed untrusted snippets only", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      // Seed a STALE Obsidian phone (>365d old) and a FRESH owner usual order.
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        category: "Food, Dining & Delivery",
        verifiedDetails: {
          phoneNumber: {
            value: "+34900111000",
            observedAt: "2025-01-01",
            verifiedBy: "owner_note",
          },
          usualOrder: {
            value: "1 chicken durum, no onion",
            observedAt: "2026-12-10",
            provenanceClass: "owner_instruction",
            verifiedBy: "owner",
          },
        },
      });

      const receivedSynthPayloads: unknown[] = [];

      const res = await runFastPreCallResearch(
        { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
        {
          obsidianStore: store,
          earlyCancelStragglers: false,
          sources: {
            places: async () => [
              {
                venueName: "Kebab Ejemplo",
                phoneNumber: "+34900333444",
                snippet: "Kebab Ejemplo updated phone",
                observedAt: "2026-12-19",
              },
            ],
            email: async () => [
              {
                title: "Glovo receipt - Kebab Ejemplo",
                snippet:
                  "Kebab Ejemplo receipt IBAN ES91 2100 0418 4502 0005 1332 order 2 lamb wraps",
                orderDetails: "2 lamb wraps",
                observedAt: "2026-12-18",
              },
            ],
          },
          scopedUnprivilegedSynthesizer: async (payload) => {
            receivedSynthPayloads.push(payload);
            return {
              summary: "Conflicting phone between 2025 note and 2026 Places listing.",
              suggestedOrderCandidate: "2 lamb wraps",
            };
          },
          now: () => fixedNow,
        },
      );

      // Stale Obsidian phone bypassed Stage 0 short-circuit so Stage 1 ran!
      expect(res.stageReached).toBe(1);
      expect(res.shortCircuited).toBe(false);

      // Stale phone warning emitted & conflict marked `verify_stale_canonical`!
      expect(res.staleWarnings.some((w) => w.field === "phone_number")).toBe(true);
      const phoneConflict = res.conflicts.find((c) => c.field === "phone_number");
      expect(phoneConflict).toBeDefined();
      expect(phoneConflict?.resolution).toBe("verify_stale_canonical");
      expect(phoneConflict?.winner.value).toBe("+34900111000");
      expect(phoneConflict?.challenger.value).toBe("+34900333444");

      // Owner instruction usual order beats email receipt (`trust_canonical_owner`)!
      expect(res.usualOrder?.value).toBe("1 chicken durum, no onion");
      expect(res.usualOrder?.provenance.provenanceClass).toBe("owner_instruction");
      const orderConflict = res.conflicts.find(
        (c) =>
          c.field === "usual_order" &&
          c.challenger.provenance.sourceKind === "email_external_claim",
      );
      expect(orderConflict?.resolution).toBe("trust_canonical_owner");

      // Scoped unprivileged synthesizer ran, received ONLY scrubbed untrusted snippets (NO IBAN!),
      // and its output stays `inference` (NEVER overriding owner instruction!).
      expect(res.synthesizerInvoked).toBe(true);
      expect(receivedSynthPayloads).toHaveLength(1);
      expect(JSON.stringify(receivedSynthPayloads[0])).not.toContain("ES91 2100");
      const synthInference = res.inferences.find(
        (i) => i.provenance.sourceKind === "synthesizer_inference",
      );
      expect(synthInference?.provenance.provenanceClass).toBe("inference");
      expect(synthInference?.value).toContain("Conflicting phone");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("Stage 1a Hindsight pointer discovers canonical Obsidian business note on vague goal and skips Stage 1b", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      const created = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        category: "Food, Dining & Delivery",
        verifiedDetails: {
          phoneNumber: { value: "+34900333444", observedAt: "2026-12-15" },
          usualOrder: { value: "1 chicken durum, no onion", observedAt: "2026-12-15" },
        },
      });

      let placesCalls = 0;
      const res = await runFastPreCallResearch(
        { goal: "Order the usual", mandate: USUAL },
        {
          obsidianStore: store,
          sources: {
            hindsight: {
              recall: async () => [
                {
                  id: "hs-ptr-1",
                  text: `[source_kind=owner_instruction | claim_type=pointer | observed_at=2026-12-15 | pointer=obsidian://${created.path} | venue=Kebab Ejemplo] Usual kebab pointer`,
                },
              ],
            },
            places: async () => {
              placesCalls += 1;
              return [];
            },
          },
          now: () => fixedNow,
        },
      );

      expect(res.stageReached).toBe(1);
      expect(res.shortCircuited).toBe(true);
      expect(placesCalls).toBe(0);
      expect(res.obsidianBusinessPath).toBe(created.path);
      expect(res.phoneNumber?.value).toBe("+34900333444");
      expect(res.usualOrder?.value).toBe("1 chicken durum, no onion");
      expect(res.sourcesSkipped).toContain("places");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("fresh Obsidian verified phone vs conflicting Google Places phone emits escalate_to_owner, and only the owner number is excluded", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        category: "Repairs & Services",
        verifiedDetails: {
          phoneNumber: {
            value: "+34900111222",
            observedAt: "2026-12-15",
            verifiedBy: "owner_note",
          },
        },
      });

      const res = await runFastPreCallResearch(
        {
          goal: "Call Taller Ficticio Norte about brakes",
          venueName: "Taller Ficticio Norte",
          forceFreshLookup: true,
        },
        {
          obsidianStore: store,
          ownerPhoneNumbers: ["+34600000999"],
          sources: {
            places: async () => [
              {
                venueName: "Taller Ficticio Norte",
                phoneNumber: "+34900888777",
                snippet: "Taller Ficticio Norte new desk line",
                observedAt: "2026-12-19",
              },
              {
                venueName: "Taller Ficticio Norte",
                phoneNumber: "+34600000999", // enrolled owner number -> MUST be dropped!
                snippet: "Owner number spoof",
                observedAt: "2026-12-19",
              },
              {
                venueName: "Taller Ficticio Norte",
                phoneNumber: "+34806123456", // Service charges are checked before dialing.
                snippet: "Premium line",
                observedAt: "2026-12-19",
              },
            ],
          },
          now: () => fixedNow,
        },
      );

      expect(res.phoneNumber?.value).toBe("+34900111222");
      expect(
        res.conflicts.map(({ field, resolution, challenger }) => [
          field,
          resolution,
          challenger.value,
        ]),
      ).toEqual([
        ["phone_number", "escalate_to_owner", "+34900888777"],
        ["phone_number", "escalate_to_owner", "+34806123456"],
      ]);
      expect(JSON.stringify(res)).not.toContain("+34600000999");
      expect(JSON.stringify(res)).toContain("+34806123456");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test.each([
    ["Places, against two sites", "places"],
    ["an old saved note, against Places", "note"],
  ] as const)("an Italian premium number is kept as evidence from %s", async (_case, from) => {
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const venueName = "Officina Fittizia Aurora";
    const premium = "+39892018";
    const other = from === "places" ? "+34910000001" : "+390600000000";
    const store = await configureObsidianBusinessStore(await makeTempVault(), () => {}, {
      now: () => fixedNow,
    });
    try {
      if (from === "note")
        await store!.upsertBusinessNote({
          writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
          businessName: venueName,
          category: "Repairs & Services",
          verifiedDetails: {
            phoneNumber: { value: premium, observedAt: "2024-01-15", verifiedBy: "owner_note" },
          },
        });
      const hit = { venueName, snippet: venueName, observedAt: "2026-12-19" };
      const res = await runFastPreCallResearch(
        { goal: `Call ${venueName} about brakes`, venueName, forceFreshLookup: true },
        {
          obsidianStore: store,
          sources: {
            places: async () => [{ ...hit, phoneNumber: from === "places" ? premium : other }],
            public_web: async () =>
              from === "places"
                ? ["uno.example.es", "dos.example.com"].map((host) => ({
                    snippet: venueName,
                    url: `https://${host}/a`,
                    phoneNumber: other,
                  }))
                : [],
          },
          now: () => fixedNow,
        },
      );
      expect(JSON.stringify(res)).toContain(other);
      expect(JSON.stringify(res)).toContain(premium);
      expect(res.conflicts.some(({ field }) => field === "phone_number")).toBeTrue();
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("regression S3/Bugbot-4989528799: public_web fails closed without concrete venue tokens", async () => {
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    let webCalls = 0;

    const res = await runFastPreCallResearch(
      { goal: "Call and order the usual", mandate: USUAL },
      {
        sources: {
          public_web: async () => {
            webCalls += 1;
            return [
              {
                url: "https://uno.example.es/a",
                phoneNumber: "+34900111222",
                snippet: "Random venue +34900111222",
                observedAt: "2026-12-19",
              },
              {
                url: "https://dos.example.com/b",
                phoneNumber: "+34900111222",
                snippet: "Random venue +34900111222",
                observedAt: "2026-12-19",
              },
            ];
          },
        },
        now: () => fixedNow,
      },
    );

    expect(webCalls).toBe(0);
    expect(res.sourcesSkipped).toContain("public_web");
    expect(res.phoneNumber).toBeUndefined();
  });

  test("regression S4/S5/Bugbot-4989528819: forceFreshLookup disables early cancel, early cancel never aborts public_web, late aborted sources never mutate state, and untrustedSnippets order is deterministic", async () => {
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    // 1. `forceFreshLookup: true` does NOT cancel `email`, and normal mode does NOT early-cancel `public_web`!
    let publicWebAborted = false;
    const resNormal = await runFastPreCallResearch(
      { goal: "Call Taller Ficticio Norte", venueName: "Taller Ficticio Norte" },
      {
        earlyCancelStragglers: true,
        sources: {
          places: async (_q, sig) => {
            await delay(10, sig);
            return [
              {
                venueName: "Taller Ficticio Norte",
                phoneNumber: "+34900111222",
                snippet: "Taller Ficticio Norte",
                observedAt: "2026-12-19",
              },
            ];
          },
          public_web: async (_q, sig) => {
            sig.addEventListener("abort", () => {
              publicWebAborted = true;
            });
            await delay(80, sig);
            return [
              {
                url: "https://alfa.example.es/taller",
                venueName: "Taller Ficticio Norte",
                phoneNumber: "+34900777888",
                snippet: "Taller Ficticio Norte +34900777888",
                observedAt: "2026-12-19",
              },
              {
                url: "https://beta.example.com/taller",
                venueName: "Taller Ficticio Norte",
                phoneNumber: "+34900777888",
                snippet: "Taller Ficticio Norte +34900777888",
                observedAt: "2026-12-19",
              },
            ];
          },
        },
        now: () => fixedNow,
      },
    );
    expect(publicWebAborted).toBe(false);
    // Because public_web was NOT early-cancelled, the conflict between Places & multi-domain web is deterministically detected!
    expect(resNormal.conflicts.some((c) => c.field === "phone_number")).toBe(true);

    // 2. Late source that ignores AbortSignal and resolves after timeout MUST NOT mutate shared buckets!
    const resLate = await runFastPreCallResearch(
      { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
      {
        perSourceTimeoutMs: 40,
        totalTimeoutMs: 250,
        sources: {
          places: async () => [
            {
              venueName: "Kebab Ejemplo",
              phoneNumber: "+34900333444",
              snippet: "Kebab Ejemplo",
              observedAt: "2026-12-19",
            },
          ],
          email: async () => {
            // Deliberately ignore AbortSignal and resolve late!
            await new Promise((r) => setTimeout(r, 90));
            return [
              {
                title: "Kebab Ejemplo late email",
                snippet: "LATE_ABORTED_LEAK Kebab Ejemplo",
                orderDetails: "LATE_ORDER_LEAK",
                observedAt: "2026-12-19",
              },
            ];
          },
        },
        now: () => fixedNow,
      },
    );
    expect(resLate.sourcesAborted).toContain("email");
    expect(JSON.stringify(resLate)).not.toContain("LATE_ABORTED_LEAK");
    expect(JSON.stringify(resLate)).not.toContain("LATE_ORDER_LEAK");

    // 3. `untrustedSnippets` forwarded to synthesizer have identical deterministic order regardless of completion timing!
    const synthOrderA: string[] = [];
    const synthOrderB: string[] = [];
    await runFastPreCallResearch(
      { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
      {
        sources: buildSnippetOrderPair(10, 60),
        scopedUnprivilegedSynthesizer: async (payload) => {
          synthOrderA.push(...payload.untrustedSnippets.map((s) => s.sourceId));
          return undefined;
        },
        now: () => fixedNow,
      },
    );
    await runFastPreCallResearch(
      { goal: "Order the usual from Kebab Ejemplo", venueName: "Kebab Ejemplo", mandate: USUAL },
      {
        sources: buildSnippetOrderPair(60, 10),
        scopedUnprivilegedSynthesizer: async (payload) => {
          synthOrderB.push(...payload.untrustedSnippets.map((s) => s.sourceId));
          return undefined;
        },
        now: () => fixedNow,
      },
    );
    expect(synthOrderA).toEqual(["email:e1", "whatsapp:w1"]);
    expect(synthOrderB).toEqual(synthOrderA);
  });

  test("regression S6/S12/S13/S15/Bugbot-4989528804/4989528830/4989528837/4989528842: metadata scrubbing, untrusted pointer filtering, aging/partial-token Stage 0 gate, fallback scopes, conflict labels & synthesizer notes", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");

    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Food, Dining & Delivery.md"),
      "# Food, Dining & Delivery\n- No onion ever. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]\n",
    );
    await writeFile(
      join(vault, DEFAULT_PREFERENCES_DIR, "Standing Instructions.md"),
      "# Standing Instructions\n- Confirm total price. [observed: 2026-12-01 | provenance: owner_instruction | verified_by: owner]\n",
    );

    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    expect(store).toBeDefined();

    try {
      // Seed an AGING Obsidian note (200d old phone -> aging, NOT fresh!) WITHOUT `- **Category**:` (S12!)
      const agingNotePath = `${DEFAULT_BUSINESSES_DIR}/Kebab Ejemplo.md`;
      await writeFile(
        join(vault, agingNotePath),
        [
          "# Kebab Ejemplo",
          "",
          "## Verified Details",
          "- **Phone**: +34900333444 [observed: 2026-05-01 | provenance: independent_verification | verified_by: owner_note]",
          "",
        ].join("\n"),
      );
      // Seed an unrelated business note to test Hindsight pointer hijack protection (S15 / Bugbot 4989528804)
      const unrelatedRes = await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Taller Ficticio Norte",
        verifiedDetails: { phoneNumber: { value: "+34900111222", observedAt: "2026-12-19" } },
      });

      // 1. Bugbot 4989528830 + S12: AGING phone does NOT short-circuit Stage 0, AND missing Category still loads Food, Dining & Delivery!
      let placesCalls = 0;
      const agingRes = await runFastPreCallResearch(
        {
          goal: "Call Kebab Ejemplo to order dinner",
          venueName: "Kebab Ejemplo",
          category: "Food, Dining & Delivery",
        },
        {
          obsidianStore: store,
          ownerPhoneNumbers: ["+34600000999"],
          sources: {
            places: async () => {
              placesCalls += 1;
              return [
                {
                  venueName: "Kebab Ejemplo",
                  phoneNumber: "+34900333444",
                  url: "https://places.example/kebab?key=sk-live-1234567890abcdef1234",
                  verifiedBy: "google_places IBAN ES91 2100 0418 4502 0005 1332",
                  snippet: "Kebab Ejemplo",
                  observedAt: "2026-12-19",
                },
              ];
            },
            hindsight: {
              recall: async () => [
                {
                  id: "hs-owner-num",
                  // S6: owner phone in Hindsight must NEVER surface as a reconciliation conflict!
                  text: "[source_kind=call_outcome | observed_at=2026-12-19 | phone=+34600000999] Owner number note",
                },
              ],
            },
          },
          now: () => fixedNow,
        },
      );
      expect(agingRes.stageReached).toBe(1);
      expect(agingRes.shortCircuited).toBe(false);
      expect(placesCalls).toBe(1);
      // S12: the structured fallback category loads its scope when the note has no `- **Category**:`.
      expect(agingRes.loadedPreferencePaths).toContain(
        `${DEFAULT_PREFERENCES_DIR}/Food, Dining & Delivery.md`,
      );
      // S13: raw.url & raw.verifiedBy secrets were scrubbed!
      expect(JSON.stringify(agingRes)).not.toContain("sk-live-1234567890abcdef1234");
      expect(JSON.stringify(agingRes)).not.toContain("ES91 2100 0418 4502 0005 1332");
      // S6: owner number in Hindsight did NOT create a conflict!
      expect(agingRes.conflicts.some((c) => c.challenger.value === "+34600000999")).toBe(false);

      // 2. Bugbot 4989528837: loose partial token lookup ("Taller") does NOT short-circuit Stage 0!
      let stage1CalledOnPartial = false;
      const partialRes = await runFastPreCallResearch(
        { goal: "Call Taller" },
        {
          obsidianStore: store,
          sources: {
            places: async () => {
              stage1CalledOnPartial = true;
              return [];
            },
          },
          now: () => fixedNow,
        },
      );
      expect(stage1CalledOnPartial).toBe(true);
      expect(partialRes.shortCircuited).toBe(false);

      // 3. S15 + Bugbot 4989528804 + Bugbot 4989528842:
      //    - external_claim & unrelated Hindsight pointers MUST NOT hijack obsidianBusinessPath
      //    - non-owner verified Places phone vs unverified email phone uses `trust_independent_verification`
      //    - synthesizer `notes` are scrubbed & ingested as `synthesizer_inference`
      const isolatedRes = await runFastPreCallResearch(
        { goal: "Call Pizzeria Nueva", venueName: "Pizzeria Nueva" },
        {
          obsidianStore: store,
          earlyCancelStragglers: false,
          sources: {
            hindsight: {
              recall: async () => [
                {
                  id: "hs-evil",
                  text: `[source_kind=external_claim | observed_at=2026-12-19 | pointer=obsidian://${unrelatedRes.path}] Hijack attempt`,
                },
                {
                  id: "hs-wrong-biz",
                  text: `[source_kind=call_outcome | observed_at=2026-12-19 | pointer=obsidian://${unrelatedRes.path}] Wrong business pointer`,
                },
              ],
            },
            places: async () => [
              {
                venueName: "Pizzeria Nueva",
                phoneNumber: "+34900555111",
                snippet: "Pizzeria Nueva official",
                observedAt: "2026-12-19",
              },
            ],
            email: async () => [
              {
                title: "Pizzeria Nueva receipt",
                snippet: "Pizzeria Nueva receipt phone +34900555999",
                phoneNumber: "+34900555999",
                observedAt: "2026-12-18",
              },
            ],
          },
          scopedUnprivilegedSynthesizer: async () => ({
            summary: "Places and email list different numbers.",
            notes: [
              "Email receipt phone is unverified.",
              "Scrub secret sk-live-1234567890abcdef1234 in note.",
            ],
          }),
          now: () => fixedNow,
        },
      );
      expect(isolatedRes.obsidianBusinessPath).toBeUndefined();
      const phoneConflict = isolatedRes.conflicts.find((c) => c.field === "phone_number");
      expect(phoneConflict?.resolution).toBe("trust_independent_verification");
      const synthNotes = isolatedRes.inferences.filter((i) =>
        i.provenance.sourceId.startsWith("synthesizer:note-"),
      );
      expect(synthNotes).toHaveLength(2);
      expect(JSON.stringify(synthNotes)).not.toContain("sk-live-1234567890abcdef1234");
    } finally {
      store![Symbol.dispose]();
    }
  });

  test("only the structured mandate asks for the usual order or receipts, whatever the wording", async () => {
    const vault = await makeTempVault();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const store = await configureObsidianBusinessStore(vault, () => {}, { now: () => fixedNow });
    try {
      await store!.upsertBusinessNote({
        writeAuthority: OBSIDIAN_WRITE_AUTHORITY,
        businessName: "Kebab Ejemplo",
        category: "Kebab shop with delivery",
        verifiedDetails: { phoneNumber: { value: "+34900333444", observedAt: "2026-12-19" } },
      });
      await writeFile(
        join(vault, DEFAULT_PREFERENCES_DIR, "Food, Dining & Delivery.md"),
        "# Food, Dining & Delivery\n- FOOD_RULE\n",
      );

      const emailQueries: { referencesTheUsual: boolean; searchReceipts: boolean }[] = [];
      const run = (
        goal: string,
        mandate?: Parameters<typeof runFastPreCallResearch>[0]["mandate"],
      ) =>
        runFastPreCallResearch(
          { goal, venueName: "Kebab Ejemplo", ...(mandate ? { mandate } : {}) },
          {
            obsidianStore: store,
            sources: {
              email: async ({ referencesTheUsual, searchReceipts }) => {
                emailQueries.push({ referencesTheUsual, searchReceipts });
                return [
                  { title: "Kebab Ejemplo receipt", snippet: "Kebab Ejemplo: 1 durum, 9 EUR" },
                ];
              },
            },
            now: () => fixedNow,
          },
        );

      // Wording that names the usual order without asking for it changes nothing.
      const negated = await run("No pidas lo de siempre, not the usual. Ask when they close.", {
        action: "information",
      });
      expect(negated.referencesTheUsual).toBe(false);
      expect(negated.shortCircuited).toBe(true);
      expect(emailQueries).toEqual([]);

      // A paraphrase with no known phrase still works once the mandate says so.
      const paraphrased = await run("Get me what I tend to have there", {
        action: "transaction",
        useUsual: true,
      });
      expect(paraphrased.referencesTheUsual).toBe(true);
      expect(paraphrased.shortCircuited).toBe(false);

      // Mandated receipts are read even though the venue is already known.
      const receipts = await run("Check what the last one cost, then ask today's price", {
        action: "information",
        searchReceipts: true,
      });
      expect(receipts.shortCircuited).toBe(false);
      expect(receipts.externalClaims.map((claim) => claim.value)).toContain(
        "Kebab Ejemplo: 1 durum, 9 EUR",
      );
      expect(emailQueries).toEqual([
        { referencesTheUsual: true, searchReceipts: false },
        { referencesTheUsual: false, searchReceipts: true },
      ]);

      // A free-form category names no scope: the mandate can select the right preference file.
      const context = await store!.readBusinessContext(
        `${DEFAULT_BUSINESSES_DIR}/Kebab Ejemplo.md`,
      );

      expect(JSON.stringify(context)).not.toContain("FOOD_RULE");
      const scoped = await store!.readBusinessContext(
        `${DEFAULT_BUSINESSES_DIR}/Kebab Ejemplo.md`,
        { fallbackCategory: "Food, Dining & Delivery" },
      );
      const actual = await run("Check the hours", {
        action: "information",
        preferenceScope: "Food, Dining & Delivery",
      });
      expect(JSON.stringify(actual)).toContain("FOOD_RULE");
      expect(JSON.stringify(scoped)).toContain("FOOD_RULE");
    } finally {
      store![Symbol.dispose]();
    }
  });
});
