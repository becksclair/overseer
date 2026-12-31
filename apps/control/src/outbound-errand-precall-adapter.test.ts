import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { GIVE_UP_MS } from "@overseer/test-support";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import {
  createDaemonPreCallSources,
  OutboundErrandOrchestrator,
  type DaemonOutboundResearchDeps,
} from "./outbound-errand.ts";
import { makeSettings, OWNER_SYNTHETIC_NUMBER } from "./outbound-errand-fixture.ts";
import type { NamedPlaceSearch } from "./phone-places.ts";
import { runFastPreCallResearch } from "./precall-research.ts";

ownClock();

const OWNER_PHONE = "+34669910242";
const OWNER_DIGITS = "34669910242";
const VENUE = "Kebab El Sol";
const PRIVATE_GOAL = `Order the usual from ${VENUE}: 1x secret durum with private note, call ${OWNER_PHONE}`;
const PRIVATE_CONTEXT = "Private context: gate code and owner order details";

function makeQuery() {
  return {
    goal: PRIVATE_GOAL,
    venueName: VENUE,
    phoneNumber: OWNER_PHONE,
    contextNotes: PRIVATE_CONTEXT,
    preferredTime: "20:30",
    searchReceipts: false,
    referencesTheUsual: true,
  };
}

function makeToolBinding(
  name: string,
  invoke: (
    name: string,
    args: unknown,
    call: { toolCallId: string; signal?: AbortSignal },
  ) => Promise<unknown>,
): OperatorToolBinding {
  return {
    tools: [{ name, description: "Deterministic test binding", inputSchema: z.object({}) }],
    invoke: (toolName, args, call) => invoke(toolName, args, call),
  };
}

type HindsightBindingInput = Parameters<
  NonNullable<DaemonOutboundResearchDeps["hindsight"]>["bind"]
>[0];
type BoundHindsight = ReturnType<NonNullable<DaemonOutboundResearchDeps["hindsight"]>["bind"]>;

function makeHindsightIntegration(
  onInvoke: (
    name: string,
    args: unknown,
    callId: string | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<unknown>,
  onBind?: (input: HindsightBindingInput) => void,
): NonNullable<DaemonOutboundResearchDeps["hindsight"]> {
  return {
    bind: (input) => {
      onBind?.(input);
      const bound = {
        tools: [
          {
            name: "memory_recall",
            description: "Deterministic recall",
            inputSchema: z.object({ query: z.string() }),
          },
        ],
        invoke: async (
          name: string,
          args: unknown,
          callId: string | undefined,
          signal?: AbortSignal,
        ) =>
          (await onInvoke(name, args, callId, signal)) as Awaited<
            ReturnType<BoundHindsight["invoke"]>
          >,
      };
      return bound as unknown as BoundHindsight;
    },
  };
}

describe("createDaemonPreCallSources", () => {
  test("splits structured Places from public_web and preserves independent web URLs without duplicate queries", async () => {
    const placeQueries: string[] = [];
    const webQueries: string[] = [];
    const placeSearch: NamedPlaceSearch = async (query, center, _tag, signal) => {
      placeQueries.push(query);
      expect(center).toEqual({ latitude: 40.416, longitude: -3.703 });
      expect(signal).toBeInstanceOf(AbortSignal);
      return [{ name: VENUE, address: "Calle Mayor 5, Madrid", ...center! }];
    };
    const publicWebBinding = makeToolBinding("public_web_search", async (name, args, call) => {
      expect(name).toBe("public_web_search");
      const query = (args as { query?: string }).query ?? "";
      expect((args as { maxResults?: number }).maxResults).toBe(4);
      expect(call.signal?.aborted).toBe(false);
      webQueries.push(query);
      return {
        kind: "untrusted",
        source: "public_web",
        data: {
          results: [
            {
              title: "Directory one",
              url: "https://uno.example.test/kebab",
              snippet: `${VENUE} phone +34912345678`,
            },
            {
              title: "Directory two",
              url: "https://dos.example.test/kebab",
              snippet: `${VENUE} opening hours`,
            },
          ],
        },
      };
    });

    const sources = createDaemonPreCallSources({
      placeSearch,
      defaultCenter: { latitude: 40.416, longitude: -3.703 },
      publicWebBinding: () => publicWebBinding,
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });

    const places = await sources.places!(makeQuery(), AbortSignal.timeout(GIVE_UP_MS));
    const publicWeb = await sources.public_web!(makeQuery(), AbortSignal.timeout(GIVE_UP_MS));

    expect(placeQueries).toEqual([VENUE]);
    expect(webQueries).toEqual([`${VENUE} phone number opening hours`]);
    expect(placeQueries[0]).not.toBe(webQueries[0]);

    expect(places).toHaveLength(1);
    expect(places[0]).toMatchObject({
      venueName: VENUE,
      address: "Calle Mayor 5, Madrid",
      snippet: `${VENUE} — Calle Mayor 5, Madrid`,
    });
    expect(places[0]?.url).toBeUndefined();
    expect(places[0]?.title).toBeUndefined();

    expect(publicWeb).toHaveLength(2);
    expect(publicWeb.map((hit) => hit.url)).toEqual([
      "https://uno.example.test/kebab",
      "https://dos.example.test/kebab",
    ]);
    expect(publicWeb.every((hit) => hit.venueName === undefined && hit.address === undefined)).toBe(
      true,
    );
  });

  test("places never falls back to public web when structured Places returns no hits", async () => {
    const fetchBodies: unknown[] = [];
    let publicWebCalls = 0;
    const sources = createDaemonPreCallSources({
      googlePlacesApiKey: "test-places-key",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        fetchBodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return new Response(JSON.stringify({ places: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async () => {
          publicWebCalls += 1;
          return {
            kind: "untrusted",
            source: "public_web",
            data: {
              results: [
                {
                  title: "Web fallback should not be used by places",
                  url: "https://web.example.test/kebab",
                  snippet: `${VENUE} web result`,
                },
              ],
            },
          };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });

    const places = await sources.places!(makeQuery(), AbortSignal.timeout(GIVE_UP_MS));
    expect(places).toEqual([]);
    expect(publicWebCalls).toBe(0);
    expect(fetchBodies).toHaveLength(1);
    expect((fetchBodies[0] as { textQuery?: string }).textQuery).toBe(VENUE);
  });

  test("sends every external source only bounded venue tokens, never private goal/order or owner numbers", async () => {
    const hindsightQueries: string[] = [];
    const emailQueries: string[] = [];
    const whatsappQueries: string[] = [];
    const placeQueries: string[] = [];
    const webQueries: string[] = [];

    const sources = createDaemonPreCallSources({
      hindsight: makeHindsightIntegration(async (name, args) => {
        expect(name).toBe("memory_recall");
        hindsightQueries.push((args as { query: string }).query);
        return {
          kind: "recall",
          value: {
            source: "hindsight",
            trust: "untrusted",
            results: [{ text: `${VENUE} saved note` }],
          },
        };
      }),
      emailToolBinding: () =>
        makeToolBinding("email_search", async (_name, args) => {
          emailQueries.push((args as { query?: string }).query ?? "");
          return {
            kind: "untrusted",
            source: "email",
            data: {
              messages: [
                {
                  id: "receipt-1",
                  subject: `Glovo receipt — ${VENUE}`,
                  body: `${VENUE} usual order: 1x kebab mixto`,
                },
              ],
            },
          };
        }),
      whatsappToolBinding: () =>
        makeToolBinding("whatsapp_search_messages", async (_name, args) => {
          whatsappQueries.push((args as { query?: string }).query ?? "");
          return {
            kind: "untrusted",
            source: "whatsapp",
            data: {
              messages: [
                {
                  chat: VENUE,
                  text: `${VENUE} last order: 1x falafel durum`,
                },
              ],
            },
          };
        }),
      placeSearch: async (query) => {
        placeQueries.push(query);
        return [];
      },
      defaultCenter: { latitude: 40.416, longitude: -3.703 },
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async (_name, args) => {
          webQueries.push((args as { query?: string }).query ?? "");
          return { kind: "untrusted", source: "public_web", data: { results: [] } };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });

    const signal = AbortSignal.timeout(GIVE_UP_MS);
    await sources.hindsight!.recall(`${VENUE} — ${PRIVATE_GOAL}`, signal, VENUE);
    const emailHits = await sources.email!(makeQuery(), signal);
    const whatsappHits = await sources.whatsapp!(makeQuery(), signal);
    await sources.places!(makeQuery(), signal);
    await sources.public_web!(makeQuery(), signal);

    expect(hindsightQueries).toEqual([VENUE]);
    expect(placeQueries).toEqual([VENUE]);
    expect(whatsappQueries).toEqual([VENUE]);
    expect(webQueries).toEqual([`${VENUE} phone number opening hours`]);
    expect(emailQueries).toContain(VENUE);
    expect(emailQueries).toEqual(expect.arrayContaining(["Uber Eats", "Glovo", "Just Eat"]));

    const allExternalQueries = [
      ...hindsightQueries,
      ...emailQueries,
      ...whatsappQueries,
      ...placeQueries,
      ...webQueries,
    ];
    expect(allExternalQueries.length).toBeGreaterThan(0);
    for (const query of allExternalQueries) {
      expect(Buffer.byteLength(query, "utf8")).toBeLessThanOrEqual(150);
      expect(query).not.toContain("secret");
      expect(query).not.toContain("private");
      expect(query).not.toContain(OWNER_DIGITS);
      expect(query).not.toContain("gate code");
      expect(query).not.toContain("20:30");
    }

    expect(emailHits).toHaveLength(1);
    expect(emailHits[0]).toMatchObject({
      title: `Glovo receipt — ${VENUE}`,
      orderDetails: "1x kebab mixto",
    });
    expect(whatsappHits).toHaveLength(1);
    expect(whatsappHits[0]).toMatchObject({
      title: VENUE,
      orderDetails: "1x falafel durum",
    });
  });

  test("fails closed without a venue name instead of forwarding private goals", async () => {
    let externalCalls = 0;
    const sources = createDaemonPreCallSources({
      hindsight: makeHindsightIntegration(async () => {
        externalCalls += 1;
        return { kind: "recall", value: { source: "hindsight", trust: "untrusted", results: [] } };
      }),
      emailToolBinding: () =>
        makeToolBinding("email_search", async () => {
          externalCalls += 1;
          return { kind: "untrusted", source: "email", data: { messages: [] } };
        }),
      whatsappToolBinding: () =>
        makeToolBinding("whatsapp_search_messages", async () => {
          externalCalls += 1;
          return { kind: "untrusted", source: "whatsapp", data: { messages: [] } };
        }),
      placeSearch: async () => {
        externalCalls += 1;
        return [];
      },
      defaultCenter: { latitude: 40.416, longitude: -3.703 },
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async () => {
          externalCalls += 1;
          return { kind: "untrusted", source: "public_web", data: { results: [] } };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });

    const signal = AbortSignal.timeout(GIVE_UP_MS);
    const goalOnlyQuery = {
      goal: PRIVATE_GOAL,
      phoneNumber: OWNER_PHONE,
      contextNotes: PRIVATE_CONTEXT,
      preferredTime: "20:30",
      searchReceipts: false,
      referencesTheUsual: true,
    };
    expect(await sources.hindsight!.recall(PRIVATE_GOAL, signal)).toEqual([]);
    expect(await sources.email!(goalOnlyQuery, signal)).toEqual([]);
    expect(await sources.whatsapp!(goalOnlyQuery, signal)).toEqual([]);
    expect(await sources.places!(goalOnlyQuery, signal)).toEqual([]);
    expect(await sources.public_web!(goalOnlyQuery, signal)).toEqual([]);
    expect(externalCalls).toBe(0);
  });

  test("wires Hindsight as scrubbed read-only recall and keeps fixture isolation", async () => {
    const bindInputs: HindsightBindingInput[] = [];
    const invokedTools: string[] = [];
    const productionHindsight = makeHindsightIntegration(
      async (name, args) => {
        invokedTools.push(name);
        expect((args as { query: string }).query).toBe(VENUE);
        return {
          kind: "recall",
          value: {
            source: "hindsight",
            trust: "untrusted",
            results: [
              {
                text: [
                  "[source_kind=inference] Kebab El Sol saved note",
                  "## Banking",
                  "wire secret value",
                  "IBAN ES91 2100 0418 4502 0005 1332",
                ].join("\n"),
                context: "Kebab El Sol context",
              },
            ],
          },
        };
      },
      (input) => bindInputs.push(input),
    );

    const productionSources = createDaemonPreCallSources({
      hindsight: productionHindsight,
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });
    const recalled = await productionSources.hindsight!.recall(
      `${VENUE} — ${PRIVATE_GOAL}`,
      AbortSignal.timeout(GIVE_UP_MS),
      VENUE,
    );
    expect(invokedTools).toEqual(["memory_recall"]);
    expect(bindInputs).toHaveLength(1);
    expect(bindInputs[0]!.trigger).toBe("read-only");
    expect(bindInputs[0]!.claimRetain({ requestId: "r1", destination: "d1", content: "c1" })).toBe(
      false,
    );
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.text).toContain(`${VENUE} saved note`);
    expect(recalled[0]!.text).not.toContain("wire secret value");
    expect(recalled[0]!.text).not.toContain("ES91 2100");
    expect(recalled[0]!.context).toBe(`${VENUE} context`);

    let productionBindCalls = 0;
    const fixtureSources = createDaemonPreCallSources({
      hindsight: {
        bind: () => {
          productionBindCalls += 1;
          throw new Error("production Hindsight must not be used when a fixture binding exists");
        },
      },
      hindsightToolBinding: (isCurrent) =>
        makeToolBinding("hindsight_recall", async (name, args) => {
          expect(isCurrent()).toBe(true);
          expect(name).toBe("hindsight_recall");
          expect((args as { query: string }).query).toBe(VENUE);
          return {
            kind: "untrusted",
            source: "hindsight",
            data: { facts: [{ id: "fixture-1", text: `${VENUE} fixture fact` }] },
          };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });
    const fixtureRecalled = await fixtureSources.hindsight!.recall(
      `${VENUE} — ${PRIVATE_GOAL}`,
      AbortSignal.timeout(GIVE_UP_MS),
      VENUE,
    );
    expect(fixtureRecalled).toEqual([{ id: "fixture-1", text: `${VENUE} fixture fact` }]);
    expect(productionBindCalls).toBe(0);

    const inactiveFixtureSources = createDaemonPreCallSources({
      hindsight: {
        bind: () => {
          productionBindCalls += 1;
          throw new Error("production Hindsight must not be used when fixture binding is absent");
        },
      },
      hindsightToolBinding: () => undefined,
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });
    expect(
      await inactiveFixtureSources.hindsight!.recall(
        `${VENUE} — ${PRIVATE_GOAL}`,
        AbortSignal.timeout(GIVE_UP_MS),
        VENUE,
      ),
    ).toEqual([]);
    expect(productionBindCalls).toBe(0);
  });

  test("preserves fixture isolation for messaging and drops late results after abort", async () => {
    const emailBindingCalls: string[] = [];
    let fastmailBindCalls = 0;
    const emailController = new AbortController();
    const emailSources = createDaemonPreCallSources({
      fastmailRead: {
        bind: () => {
          fastmailBindCalls += 1;
          throw new Error("Fastmail must not be used when email fixture binding exists");
        },
      },
      emailToolBinding: () =>
        makeToolBinding("email_search", async (_name, args, call) => {
          emailBindingCalls.push((args as { query?: string }).query ?? "");
          expect(call.signal).toBe(emailController.signal);
          emailController.abort();
          return {
            kind: "untrusted",
            source: "email",
            data: {
              messages: [
                {
                  id: "late-email",
                  subject: `Glovo receipt — ${VENUE}`,
                  body: `${VENUE} late receipt`,
                },
              ],
            },
          };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });
    expect(await emailSources.email!(makeQuery(), emailController.signal)).toEqual([]);
    expect(emailBindingCalls.length).toBeGreaterThan(0);
    expect(fastmailBindCalls).toBe(0);

    let whatsappCalls = 0;
    const whatsappController = new AbortController();
    const whatsappSources = createDaemonPreCallSources({
      whatsappToolBinding: () =>
        makeToolBinding("whatsapp_search_messages", async () => {
          whatsappCalls += 1;
          whatsappController.abort();
          return {
            kind: "untrusted",
            source: "whatsapp",
            data: { messages: [{ chat: VENUE, text: `${VENUE} late message` }] },
          };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });
    expect(await whatsappSources.whatsapp!(makeQuery(), whatsappController.signal)).toEqual([]);
    expect(whatsappCalls).toBe(1);
  });

  test("aborted signals prevent calls and late results are dropped across all five sources", async () => {
    let calls = 0;
    const sources = createDaemonPreCallSources({
      hindsight: makeHindsightIntegration(async () => {
        calls += 1;
        return { kind: "recall", value: { source: "hindsight", trust: "untrusted", results: [] } };
      }),
      emailToolBinding: () =>
        makeToolBinding("email_search", async () => {
          calls += 1;
          return { kind: "untrusted", source: "email", data: { messages: [] } };
        }),
      whatsappToolBinding: () =>
        makeToolBinding("whatsapp_search_messages", async () => {
          calls += 1;
          return { kind: "untrusted", source: "whatsapp", data: { messages: [] } };
        }),
      placeSearch: async () => {
        calls += 1;
        return [];
      },
      defaultCenter: { latitude: 40.416, longitude: -3.703 },
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async () => {
          calls += 1;
          return { kind: "untrusted", source: "public_web", data: { results: [] } };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });

    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await sources.hindsight!.recall(`${VENUE} — ${PRIVATE_GOAL}`, preAborted.signal, VENUE),
    ).toEqual([]);
    expect(await sources.email!(makeQuery(), preAborted.signal)).toEqual([]);
    expect(await sources.whatsapp!(makeQuery(), preAborted.signal)).toEqual([]);
    expect(await sources.places!(makeQuery(), preAborted.signal)).toEqual([]);
    expect(await sources.public_web!(makeQuery(), preAborted.signal)).toEqual([]);
    expect(calls).toBe(0);

    const abortDuring = (source: "hindsight" | "email" | "whatsapp" | "places" | "public_web") => {
      const controller = new AbortController();
      const abortNow = () => {
        if (!controller.signal.aborted) controller.abort();
      };
      switch (source) {
        case "hindsight":
          return createDaemonPreCallSources({
            hindsight: makeHindsightIntegration(async () => {
              abortNow();
              return {
                kind: "recall",
                value: {
                  source: "hindsight",
                  trust: "untrusted",
                  results: [{ text: `${VENUE} late memory` }],
                },
              };
            }),
            getOwnerPhoneNumbers: () => [OWNER_PHONE],
          }).hindsight!.recall(`${VENUE} — ${PRIVATE_GOAL}`, controller.signal, VENUE);
        case "email":
          return createDaemonPreCallSources({
            emailToolBinding: () =>
              makeToolBinding("email_search", async () => {
                abortNow();
                return {
                  kind: "untrusted",
                  source: "email",
                  data: {
                    messages: [
                      {
                        id: "late-email",
                        subject: `Glovo receipt — ${VENUE}`,
                        body: `${VENUE} late receipt`,
                      },
                    ],
                  },
                };
              }),
            getOwnerPhoneNumbers: () => [OWNER_PHONE],
          }).email!(makeQuery(), controller.signal);
        case "whatsapp":
          return createDaemonPreCallSources({
            whatsappToolBinding: () =>
              makeToolBinding("whatsapp_search_messages", async () => {
                abortNow();
                return {
                  kind: "untrusted",
                  source: "whatsapp",
                  data: { messages: [{ chat: VENUE, text: `${VENUE} late message` }] },
                };
              }),
            getOwnerPhoneNumbers: () => [OWNER_PHONE],
          }).whatsapp!(makeQuery(), controller.signal);
        case "places":
          return createDaemonPreCallSources({
            placeSearch: async () => {
              abortNow();
              return [
                {
                  name: VENUE,
                  address: "Calle Mayor 5",
                  latitude: 40.416,
                  longitude: -3.703,
                },
              ];
            },
            defaultCenter: { latitude: 40.416, longitude: -3.703 },
            getOwnerPhoneNumbers: () => [OWNER_PHONE],
          }).places!(makeQuery(), controller.signal);
        case "public_web":
          return createDaemonPreCallSources({
            publicWebBinding: () =>
              makeToolBinding("public_web_search", async () => {
                abortNow();
                return {
                  kind: "untrusted",
                  source: "public_web",
                  data: {
                    results: [
                      {
                        title: "Late web",
                        url: "https://late.example.test/kebab",
                        snippet: `${VENUE} late web`,
                      },
                    ],
                  },
                };
              }),
            getOwnerPhoneNumbers: () => [OWNER_PHONE],
          }).public_web!(makeQuery(), controller.signal);
      }
    };

    for (const source of ["hindsight", "email", "whatsapp", "places", "public_web"] as const) {
      expect(await abortDuring(source)).toEqual([]);
    }
  });

  test("goal-only research never sends private instructions to recall", async () => {
    let calls = 0;
    const sources = createDaemonPreCallSources({
      hindsight: makeHindsightIntegration(async () => {
        calls++;
        return { kind: "recall", value: { source: "hindsight", trust: "untrusted", results: [] } };
      }),
    });
    for (const goal of [
      "Reschedule my fertility consultation on Tuesday",
      "Two cheeseburgers without mustard",
    ])
      await runFastPreCallResearch({ goal }, { sources });
    expect(calls).toBe(0);
  });
  test("production Places rejects unrelated search results", async () => {
    const sources = createDaemonPreCallSources({
      googlePlacesApiKey: "fixture",
      fetchImpl: (async () =>
        Response.json({
          places: [
            { displayName: { text: "Pizza Planet" }, internationalPhoneNumber: "+34 912 345 678" },
          ],
        })) as unknown as typeof fetch,
    });
    const result = await runFastPreCallResearch(
      { venueName: "Garden Books", goal: "Ask about stock" },
      { sources },
    );
    expect(result.phoneNumber).toBeUndefined();
    // It is not taken for the one that was asked for, and not lost either.
    expect(result.otherPlaces).toMatchObject([
      { venueName: "Pizza Planet", phoneNumber: "+34912345678" },
    ]);
  });
  test("whether a place is open now is dated evidence for a call, and no lasting hours", async () => {
    const sources = createDaemonPreCallSources({
      googlePlacesApiKey: "fixture",
      fetchImpl: (async () =>
        Response.json({
          places: [
            {
              displayName: { text: VENUE },
              regularOpeningHours: { weekdayDescriptions: ["Friday: 6:00 PM – 1:00 AM"] },
              currentOpeningHours: { openNow: true, nextCloseTime: "2026-12-31T14:00:00Z" },
              timeZone: { id: "Pacific/Auckland" },
            },
          ],
        })) as unknown as typeof fetch,
    });
    const result = await runFastPreCallResearch(
      { venueName: VENUE, goal: "Ask about stock" },
      { sources },
    );
    const [found] = await sources.places!(makeQuery(), AbortSignal.timeout(GIVE_UP_MS));
    expect(found!.openingHours).toBe("Friday: 6:00 PM – 1:00 AM");
    expect(found!.snippet).toContain("Open until Friday 2027-01-01 03:00 UTC+13:00, ");
    expect(found!.snippet).toMatch(/, checked \w+ \d{4}-/u);
    // A date and an offset are no number to call.
    expect(result.phoneNumber).toBeUndefined();
  });
  test("a source that breaks before a call is named, and one that finds nothing is not", async () => {
    const refused = { kind: "denied", reason: "The search is down." };
    const sources = createDaemonPreCallSources({
      googlePlacesApiKey: "fixture",
      fetchImpl: (async () => new Response("", { status: 403 })) as unknown as typeof fetch,
      hindsight: makeHindsightIntegration(async () => ({ kind: "unavailable", reason: "Down" })),
      publicWebBinding: () => makeToolBinding("public_web_search", async () => refused),
    });
    const input = { venueName: VENUE, goal: "Ask about hours" };
    const result = await runFastPreCallResearch(input, { sources });
    expect(result.sourcesUnread).toEqual([
      { sourceId: "hindsight", reason: "The memory gave no answer." },
      { sourceId: "places", reason: "The search for places answered 403." },
      { sourceId: "public_web", reason: refused.reason },
    ]);

    const nothing = { places: async () => [], public_web: async () => [] };
    expect((await runFastPreCallResearch(input, { sources: nothing })).sourcesUnread).toEqual([]);
  });
  test("distinct Places identities cannot merge partial branches", async () => {
    const sources = createDaemonPreCallSources({
      googlePlacesApiKey: "fixture",
      fetchImpl: (async () =>
        Response.json({
          places: [
            { id: "north", displayName: { text: VENUE }, formattedAddress: "North Street" },
            {
              id: "south",
              displayName: { text: VENUE },
              internationalPhoneNumber: "+34 912 345 679",
            },
          ],
        })) as unknown as typeof fetch,
    });
    const result = await runFastPreCallResearch(
      { venueName: VENUE, goal: "Ask about pickup" },
      { sources },
    );
    expect(result.businessLookupBlocked).toBe("ambiguous");
    expect(result.phoneNumber).toBeUndefined();
  });
  test.each([
    "Pizza Planet phone +442079460001. Garden Cafe phone +442079460002.",
    "Pizza Planet phone +442079460001.",
  ])("web numbers must belong to the venue: %s", async (snippet) => {
    const sources = createDaemonPreCallSources({
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async () => ({
          kind: "untrusted",
          source: "public_web",
          data: {
            results: ["one.test", "two.test"].map((host) => ({
              url: "https://" + host + "/listing",
              title: "Restaurants near Garden Cafe",
              snippet,
            })),
          },
        })),
    });
    const result = await runFastPreCallResearch(
      { venueName: "Garden Cafe", goal: "Ask about hours" },
      { sources },
    );
    expect(result.phoneNumber).toBeUndefined();
  });
  test.each([
    "+39 055 1234567",
    "+39 335 121 212 4,7 (325 recensioni)",
    "+39 055 123 45 67 ore 9-18",
  ])("no Italian number is read from a listing: %s", async (listed) => {
    const sources = createDaemonPreCallSources({
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async () => ({
          kind: "untrusted",
          source: "public_web",
          data: {
            results: ["one.test", "two.test"].map((host) => ({
              url: "https://" + host + "/listing",
              title: "Osteria della Civetta",
              snippet: "Osteria della Civetta tel " + listed,
            })),
          },
        })),
    });
    const result = await runFastPreCallResearch(
      { venueName: "Osteria della Civetta", goal: "Chiedi gli orari" },
      { sources },
    );
    expect(result.phoneNumber).toBeUndefined();
  });
  test.each([
    ["a namesake in Madrid", "+34910000001", "auto", "+39 055 0000000", 2, false],
    ["a namesake in Rome", "+390600000000", "auto", "+39 055 0000000", 2, false],
    ["the number both sites list", "+390550000000", "auto", "+39 055 0000000", 2, true],
    [
      "a number both sites list with more digits",
      "+39055000000",
      "auto",
      "+39 055 0000000",
      2,
      false,
    ],
    ["one site against Places", "+34910000001", "auto", "+39 055 0000000", 1, true],
    ["a foreign number for an Italian call", "+34910000001", "it-IT", "", 2, false],
    ["an Italian number for an Italian call", "+390550000000", "it-IT", "", 2, true],
  ] as const)("whether to dial: %s", async (_case, found, targetLanguage, listed, sites, dials) => {
    const venueName = "Pizzeria Luna Blu";
    const calls: string[] = [];
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: {
        placeCall: async (number: string) => {
          calls.push(number);
          return { commandId: "dial", ok: true, timestamp: new Date().toISOString() };
        },
        snapshot: () => ({ connected: true, deviceId: "dev", callState: null, updatedAt: null }),
        isCellularCallInProgress: () => false,
        onCallStateChange: () => () => {},
      },
      preCallResearch: () => ({
        sources: {
          ...createDaemonPreCallSources({
            publicWebBinding: () =>
              makeToolBinding("public_web_search", async () => ({
                kind: "untrusted",
                source: "public_web",
                data: {
                  results: ["one.test", "two.test"].slice(0, sites).map((host) => ({
                    url: "https://" + host + "/listing",
                    title: venueName,
                    snippet: listed ? venueName + " Tel. " + listed : venueName + ", Firenze",
                  })),
                },
              })),
          }),
          places: async () => [{ venueName, snippet: venueName, phoneNumber: found }],
        },
      }),
      schedulerIntervalMs: 0,
    });
    const result = await orch.executeOutboundErrand("owner", {
      goal: "Ask if they have a table for two tonight.",
      venueName,
      targetLanguage,
    });
    orch.close();
    // Without a chat to ask in, the question itself is a call to the owner.
    expect(calls).toEqual([dials ? found : OWNER_SYNTHETIC_NUMBER]);
    if (!dials)
      expect(result).toMatchObject({
        status: "needs_owner_confirmation",
        candidatePhoneNumbers: [found],
      });
  });
  test("independent web evidence conflicts with a different Places number", async () => {
    const sources = createDaemonPreCallSources({
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async () => ({
          kind: "untrusted",
          source: "public_web",
          data: {
            results: ["one.test", "two.test"].map((host) => ({
              url: "https://" + host + "/listing",
              title: VENUE,
              snippet: VENUE + " phone +34912345678",
            })),
          },
        })),
    });
    const result = await runFastPreCallResearch(
      { venueName: VENUE, goal: "Ask about hours" },
      {
        sources: {
          ...sources,
          places: async () => [{ venueName: VENUE, snippet: VENUE, phoneNumber: "+34912345679" }],
        },
      },
    );
    expect(
      result.conflicts.some(
        (c) => c.field === "phone_number" && c.resolution === "escalate_to_owner",
      ),
    ).toBeTrue();
  });
  test("works end-to-end with runFastPreCallResearch using deterministic mocks only", async () => {
    const captured: string[] = [];
    const sources = createDaemonPreCallSources({
      hindsight: makeHindsightIntegration(async (_name, args) => {
        captured.push((args as { query: string }).query);
        return {
          kind: "recall",
          value: {
            source: "hindsight",
            trust: "untrusted",
            results: [{ text: `${VENUE} remembered note` }],
          },
        };
      }),
      googlePlacesApiKey: "test-places-key",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { textQuery?: string };
        captured.push(body.textQuery ?? "");
        return new Response(
          JSON.stringify({
            places: [
              {
                id: "place-1",
                displayName: { text: VENUE },
                formattedAddress: "Calle Mayor 5, Madrid",
                internationalPhoneNumber: "+34 912 345 678",
                regularOpeningHours: { weekdayDescriptions: ["Mon-Sun 12:00-23:30"] },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
      emailToolBinding: () =>
        makeToolBinding("email_search", async (_name, args) => {
          captured.push((args as { query?: string }).query ?? "");
          return { kind: "untrusted", source: "email", data: { messages: [] } };
        }),
      whatsappToolBinding: () =>
        makeToolBinding("whatsapp_search_messages", async (_name, args) => {
          captured.push((args as { query?: string }).query ?? "");
          return { kind: "untrusted", source: "whatsapp", data: { messages: [] } };
        }),
      publicWebBinding: () =>
        makeToolBinding("public_web_search", async (_name, args) => {
          captured.push((args as { query?: string }).query ?? "");
          return {
            kind: "untrusted",
            source: "public_web",
            data: {
              results: [
                {
                  title: "Directory one",
                  url: "https://uno.example.test/kebab",
                  snippet: `${VENUE} listing`,
                },
                {
                  title: "Directory two",
                  url: "https://dos.example.test/kebab",
                  snippet: `${VENUE} listing`,
                },
              ],
            },
          };
        }),
      getOwnerPhoneNumbers: () => [OWNER_PHONE],
    });

    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const result = await runFastPreCallResearch(
      {
        goal: PRIVATE_GOAL,
        venueName: VENUE,
        contextNotes: PRIVATE_CONTEXT,
        preferredTime: "20:30",
        phoneNumber: OWNER_PHONE,
      },
      {
        sources,
        ownerPhoneNumbers: [OWNER_PHONE],
        earlyCancelStragglers: false,
        now: () => fixedNow,
        perSourceTimeoutMs: 2_000,
        totalTimeoutMs: 4_000,
        signal: AbortSignal.timeout(GIVE_UP_MS),
      },
    );

    expect(result.sourcesConsulted).toEqual(
      expect.arrayContaining(["hindsight", "places", "public_web", "email", "whatsapp"]),
    );
    expect(result.sourcesFailed).toEqual([]);
    expect(result.venueName?.value).toBe(VENUE);
    expect(result.phoneNumber?.value).toBe("+34912345678");
    expect(result.openingHours?.value).toBe("Mon-Sun 12:00-23:30");
    expect(captured.length).toBeGreaterThan(0);
    for (const query of captured) {
      expect(query).not.toContain("secret");
      expect(query).not.toContain("private");
      expect(query).not.toContain(OWNER_DIGITS);
      expect(query).not.toContain("gate code");
    }
  });
});
