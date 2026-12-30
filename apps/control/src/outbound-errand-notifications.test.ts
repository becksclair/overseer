import { afterEach, describe, expect, test } from "bun:test";
import type { EventEnvelope, PhoneLineCallCommandAck } from "@overseer/protocol";
import { errandTexts } from "./errand-texts.ts";
import { makeSettings, ringsAbout } from "./outbound-errand-fixture.ts";
import type { BusinessCallChoice } from "./worker-profiles.ts";
import {
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";

/** A high priority is what notifies the owner's phone, so each errand should end with one. */

const VENUE = "+34900111222";
const ALTERNATE = "+34900111444";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function setup(options: Partial<OutboundErrandOrchestratorOptions> = {}) {
  const line = {
    dialed: [] as string[],
    answer: async (): Promise<Partial<PhoneLineCallCommandAck>> => ({ ok: true }),
    async placeCall(phoneNumber: string) {
      line.dialed.push(phoneNumber);
      return { commandId: crypto.randomUUID(), ...(await line.answer()) } as never;
    },
    snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
    isCellularCallInProgress: () => false,
    onCallStateChange: () => () => {},
  };
  const clock = { now: new Date("2026-12-21T09:05:00.000Z") };
  const errands = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => makeSettings(),
    phoneLineControl: line,
    schedulerIntervalMs: 0,
    now: () => clock.now,
    ...options,
  });
  cleanups.push(() => errands.close());
  const notified = () =>
    errands.store
      .listInboxItems({ nowIso: clock.now.toISOString() })
      .filter(({ priority }) => priority === "high")
      .map(({ title }) => title);
  return { errands, line, clock, notified };
}

let sequence = 0;
const venueSays = (text: string) =>
  ({
    protocolVersion: 1,
    sessionId: "phone-session",
    provider: "openai",
    connectionEpoch: 1,
    sequence: ++sequence,
    eventId: `event-${sequence}`,
    source: "openai",
    ingestionPolicy: "exclude",
    createdAt: "2026-12-21T09:05:00.000Z",
    type: "UserTurnFinal",
    payload: { turnId: `turn-${sequence}`, text },
  }) as EventEnvelope;

async function call(
  { errands }: ReturnType<typeof setup>,
  policy: object,
  events: EventEnvelope[] | undefined,
) {
  const dialed = await errands.executeOutboundErrand("owner-1", {
    goal: "Book a table",
    venueName: "Restaurante A",
    phoneNumber: VENUE,
    policy,
  });
  if (dialed.status !== "dialing") throw new Error(`Expected a call, got ${dialed.status}`);
  if (!events) {
    await errands.handlePhoneCallEnded({ errandId: dialed.errandId, connected: false });
    return dialed.errandId;
  }
  errands.claimPendingOutboundCall({
    phoneSessionId: "first-call",
    dialedNumber: VENUE,
    callDirection: "outbound",
  });
  await errands.handlePhoneCallEnded({ phoneSessionId: "first-call", connected: true, events });
  return dialed.errandId;
}

describe("errand notifications", () => {
  test.each([
    ["is refused", async () => ({ ok: false, error: "Not ready" }), "Not called", "failed"],
    [
      "is never confirmed",
      async () => {
        throw new Error("command_timeout");
      },
      "Call not confirmed",
      "uncertain",
    ],
  ] as const)("a retry whose dial %s tells the owner once", async (_name, answer, title, state) => {
    const lab = setup();
    const errandId = await call(lab, { maxRetryAttempts: 2 }, undefined);
    expect(lab.notified()).toEqual([]);
    lab.line.answer = answer;
    lab.clock.now = new Date("2026-12-21T09:25:00.000Z");
    await lab.errands.processScheduledWork(lab.clock.now);
    lab.clock.now = new Date("2026-12-21T10:25:00.000Z");
    await lab.errands.processScheduledWork(lab.clock.now);
    expect(lab.errands.getErrand(errandId)?.state).toBe(state);
    expect(lab.notified()).toEqual([`Restaurante A — ${title}`]);
  });

  test.each([
    [
      "en",
      "The phone could not place the call. Not ready",
      "No call was placed, because the model for business calls cannot run. The provider of gpt-6.1-terra did not answer, so trying again later may work. You can choose another model in Settings, under Worker models.",
    ],
    [
      "es-ES",
      "El teléfono no pudo hacer la llamada. Respondió: «Not ready».",
      "No se ha llamado porque el modelo para llamar a los negocios no puede usarse. El proveedor de gpt-6.1-terra no respondió. Puede que funcione más tarde. Puedes elegir otro en los ajustes, en «Worker models».",
    ],
  ] as const)(
    "a retry that is not dialed says why to an owner who reads %s",
    async (language, refusedByPhone, noModel) => {
      const model = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
      let choice: BusinessCallChoice = { model };
      const lab = setup({ ownerLocale: () => language, businessCallModel: async () => choice });
      const summaries = () =>
        lab.errands.store
          .listInboxItems({ nowIso: lab.clock.now.toISOString() })
          .filter(({ priority }) => priority === "high")
          .map(({ summary }) => summary);
      const errandId = await call(lab, { maxRetryAttempts: 2 }, undefined);
      choice = {
        refused: "No call was placed.",
        because: { model: "gpt-6.1-terra", why: "unreachable" },
      };
      lab.clock.now = new Date("2026-12-21T09:25:00.000Z");
      await lab.errands.processScheduledWork(lab.clock.now);
      expect(summaries()).toEqual([noModel]);
      // The plan that the models read stays in English.
      expect(lab.errands.getErrand(errandId)?.pendingQuestion).toBe("No call was placed.");

      const other = setup({ ownerLocale: () => language });
      await call(other, { maxRetryAttempts: 2 }, undefined);
      other.line.answer = async () => ({ ok: false, error: "Not ready" });
      other.clock.now = new Date("2026-12-21T09:25:00.000Z");
      await other.errands.processScheduledWork(other.clock.now);
      const item = other.errands.store
        .listInboxItems({ nowIso: other.clock.now.toISOString() })
        .find(({ priority }) => priority === "high");
      expect(item?.summary).toBe(refusedByPhone);
    },
  );

  test.each([true, false])(
    "a declined venue and its alternate notify once (alternate can be called: %p)",
    async (callable) => {
      const model = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
      let checks = 0;
      const lab = setup({
        businessCallModel: async () =>
          ++checks === 1 || callable
            ? { model }
            : {
                refused: "Synthetic reason.",
                because: { model: "gpt-6.1-terra", why: "unreachable" },
              },
        judgeErrand: async ({ turns }) => ({
          verdict: "declined",
          evidence: turns.findLastIndex(({ speaker }) => speaker === "venue"),
        }),
      });
      const alternateVenues = [{ venueName: "Restaurante B", phoneNumber: ALTERNATE, priority: 1 }];
      await call(lab, { allowAlternateVenues: true, alternateVenues }, [
        venueSays("Lo siento, estamos completamente cerrados hoy."),
      ]);
      expect(lab.line.dialed).toEqual(callable ? [VENUE, ALTERNATE] : [VENUE]);
      expect(lab.notified()).toEqual(callable ? [] : ["Restaurante B — Not called"]);
    },
  );

  test("callbacks that promise more stay quiet until one brings the answer", async () => {
    let verdict: "callback" | "agreed" = "callback";
    const lab = setup({
      readCallBack: ringsAbout(),
      judgeCallback: async ({ turns }) =>
        ({
          verdict,
          evidence: turns.findLastIndex(({ speaker }) => speaker === "venue"),
        }) as never,
    });
    lab.errands.store.createErrand({
      errandId: "errand-callback",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: VENUE,
      goal: "Bike brake repair quote",
      state: "awaiting_venue_callback",
      createdAt: "2026-12-21T09:00:00.000Z",
    });
    const back = (phoneSessionId: string, text: string) =>
      lab.errands.handleInboundCallEnded({
        phoneSessionId,
        callerNumber: VENUE,
        events: [venueSays(`Hola, de Taller Ciclos Norte sobre los frenos: ${text}`)],
      });
    for (const id of ["one", "two"]) {
      await back(id, "seguimos mirando, te llamamos en una hora.");
      expect(lab.errands.getErrand("errand-callback")?.state).toBe("awaiting_venue_callback");
    }
    expect(lab.notified()).toEqual([]);
    verdict = "agreed";
    await back("three", "52,50 € confirmado hoy a las 18:00.");
    expect(lab.notified()).toEqual(["Taller Ciclos Norte called back"]);
  });

  test("a long open question is kept whole instead of losing the result", async () => {
    const lab = setup({
      judgeErrand: async ({ turns }) => ({
        verdict: "partial",
        evidence: turns.findLastIndex(({ speaker }) => speaker === "venue"),
      }),
    });
    const options = Array.from({ length: 16 }, (_, index) => `opción ${index + 1} en terraza`);
    const said = `Podemos daros mesa, pero hay que elegir entre ${options.join(", ")}.`;
    await call(lab, {}, [venueSays(said)]);
    expect(lab.notified()).toHaveLength(1);
    const [item] = lab.errands.store.listInboxItems({ nowIso: lab.clock.now.toISOString() });
    expect(item!.openItems!.length).toBeGreaterThan(1);
    expect(item!.openItems!.join(" ")).toContain(said);
  });
});

/** The errand is of a Spanish chat that is closed, and the owner has an English one open. */
function elsewhere(sheMayWrite: boolean, options: Partial<OutboundErrandOrchestratorOptions>) {
  const posts: string[] = [];
  const hers: string[] = [];
  const lab = setup({
    ownerLocale: () => "es-ES",
    chatLocale: () => "en",
    ownPosts: { mayTell: () => sheMayWrite, tell: (_, key) => void hers.push(key) },
    deliverOwnerChat: async ({ text }) => {
      posts.push(text);
      return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
    },
    ...options,
  });
  const items = () => lab.errands.store.listInboxItems({ nowIso: lab.clock.now.toISOString() });
  return { ...lab, posts, hers, items };
}

describe("an errand whose chat is closed while another is open", () => {
  const [own, open] = [errandTexts("es-ES"), errandTexts("en")];

  const agreed = { judgeErrand: async () => ({ verdict: "agreed", evidence: 0 }) as const };

  test("has its report in its own language if she writes of it there herself", async () => {
    const lab = elsewhere(true, agreed);
    await call(lab, {}, [venueSays("Yes, that is booked.")]);
    expect(lab.posts).toEqual([]);
    expect(lab.hers).toHaveLength(1);
    expect(lab.items()).toMatchObject([{ lockScreenSummary: own.lockScreen.confirmed }]);
  });

  test("has it in that of the open one if the report goes there", async () => {
    const lab = elsewhere(false, agreed);
    await call(lab, {}, [venueSays("Yes, that is booked.")]);
    expect(lab.posts).toEqual([expect.stringContaining(`${open.report.goal}: `)]);
    expect(lab.items()).toMatchObject([{ lockScreenSummary: open.lockScreen.confirmed }]);
  });

  test.each([
    ["nobody answered and she calls again", { maxRetryAttempts: 2 }, undefined, {}],
    [
      "they are to call back",
      {},
      [venueSays("We will call you back in an hour.")],
      { judgeErrand: async () => ({ verdict: "callback", evidence: 0 }) as const },
    ],
  ] as const)(
    "has it in that of the open one if the errand goes on, as when %s",
    async (_, policy, events, options) => {
      const lab = elsewhere(true, options);
      await call(lab, policy, events && [...events]);
      expect(lab.hers).toEqual([]);
      expect(lab.posts).toEqual([expect.stringContaining(`${open.report.goal}: `)]);
    },
  );

  test("has its report in its own language if they are to call back and the owner stopped it", async () => {
    const lab = elsewhere(true, {
      judgeErrand: async () => {
        // The owner decides while the call is up.
        const [errand] = lab.errands.store.listErrands();
        lab.errands.store.setOwnerCancelledLive(
          errand!.errandId,
          true,
          lab.clock.now.toISOString(),
        );
        return { verdict: "callback", evidence: 0 } as const;
      },
    });
    const errandId = await call(lab, {}, [venueSays("We will call you back in an hour.")]);
    expect(lab.errands.getErrand(errandId)?.state).toBe("cancelled");
    expect(lab.posts).toEqual([]);
    expect(lab.hers).toHaveLength(1);
    expect(lab.items()).toMatchObject([{ lockScreenSummary: own.lockScreen.waiting }]);
  });

  test.each([true, false])(
    "tells that the venue never called back where that is read (by herself: %p)",
    async (sheMayWrite) => {
      const lab = elsewhere(sheMayWrite, {});
      lab.errands.store.createErrand({
        errandId: "waiting",
        originatingSessionId: "closed",
        venueName: "Restaurante A",
        normalizedPhone: VENUE,
        goal: "Book a table",
        state: "awaiting_venue_callback",
        callbackExpectedUntil: "2026-12-21T08:00:00.000Z",
        retryCount: 1,
        policy: { maxRetryAttempts: 1 },
      });
      await lab.errands.processScheduledWork(lab.clock.now);
      const { title } = sheMayWrite ? own : open;
      expect(lab.posts).toHaveLength(sheMayWrite ? 0 : 1);
      expect(lab.items()).toMatchObject([{ title: `Restaurante A — ${title.noConfirmedAnswer}` }]);
    },
  );

  test("leaves in its own language what only the inbox has", async () => {
    const lab = elsewhere(false, {});
    await call(lab, { maxRetryAttempts: 2 }, undefined);
    lab.line.answer = async () => ({ ok: false, error: "Not ready" });
    lab.clock.now = new Date("2026-12-21T09:25:00.000Z");
    await lab.errands.processScheduledWork(lab.clock.now);
    expect(lab.notified()).toEqual([`Restaurante A — ${own.title.notCalled}`]);
  });
});
