import {
  objectiveSchema,
  type Objective,
  type ObjectiveDetail,
  type ObjectiveLearned,
  type ObjectiveStamp,
  type ObjectiveSummary,
} from "@overseer/protocol";
import type { ObjectivesPanelApi } from "./objectives-api.ts";

const turn = { sessionId: "today", id: "task-1" };
const mail = [{ kind: "mail" as const, name: "Lamp shop" }];
const stamp: ObjectiveStamp = {
  by: "kate",
  from: [turn],
  sources: [],
  at: "2026-03-03T10:12:00.000Z",
};
const learned = (text: string, evidence: string[] = []): ObjectiveLearned => ({
  ...stamp,
  text,
  evidence,
  sources: mail,
});

/** Invented work in every state that the view can show. */
export const lampReturn: Objective = objectiveSchema.parse({
  id: "lamp",
  revision: 6,
  state: "waiting",
  title: "Return the reading lamp",
  goal: "The refund of €48 for the lamp is on the account.",
  plan: stamp,
  limits: [
    { ...stamp, id: "postage", text: "Up to €10 for postage", spend: { max: 10, currency: "EUR" } },
    { ...stamp, id: "calls", text: "Only write to the shop, no calls" },
  ],
  until: "2026-04-01T08:00:00.000Z",
  origin: turn,
  evidence: [
    {
      ...stamp,
      id: "deadline",
      text: "The shop takes returns until 10 March",
      sources: mail,
      at: "2026-03-01T09:30:00.000Z",
      correctedBy: "deadline-2",
    },
    {
      ...stamp,
      id: "deadline-2",
      text: "The shop takes returns until 14 March",
      sources: [{ kind: "web", name: "lamps.example" }],
      at: "2026-03-02T11:00:00.000Z",
    },
    {
      ...stamp,
      id: "parcel",
      text: "The parcel was dropped off at the kiosk",
      sources: [],
      at: "2026-03-03T10:10:00.000Z",
    },
  ],
  steps: [
    {
      ...stamp,
      id: "label",
      text: "Ask the shop for a return label",
      status: "done",
      dependsOn: [],
      evidence: ["deadline"],
      outputs: [{ ...learned("Asked for a label by mail"), id: "asked", kind: "message" }],
      sources: mail,
      updatedAt: "2026-03-01T09:40:00.000Z",
    },
    {
      ...stamp,
      id: "send",
      text: "Send the parcel",
      status: "done",
      notes: { ...stamp, text: "Receipt number is on the photo in the notes" },
      dependsOn: ["label"],
      evidence: ["parcel"],
      outputs: [{ ...learned("", []), isRemoved: true, id: "note", kind: "note" }],
      sources: [],
      updatedAt: "2026-03-03T10:12:00.000Z",
    },
    {
      ...stamp,
      id: "refund",
      text: "Check for the refund",
      status: "in_progress",
      dependsOn: ["send"],
      evidence: [],
      outputs: [],
      updatedAt: "2026-03-03T10:12:00.000Z",
    },
  ],
  latest: learned("The parcel is on its way back to the shop.", ["parcel"]),
  waitingFor: { ...learned("The shop confirms that the parcel arrived"), kind: "person" },
  every: { minutes: 1440, from: "2026-03-04T08:00:00.000Z" },
  lastCheck: {
    ...learned("The page of the shop did not load"),
    at: "2026-03-05T08:01:00.000Z",
    runId: "run-2",
    outcome: "failed",
  },
  failedChecks: 2,
  nextWakeAt: "2026-03-06T08:00:00.000Z",
  createdAt: "2026-03-01T09:25:00.000Z",
  updatedAt: "2026-03-03T10:12:00.000Z",
  updatedBy: "kate",
} satisfies Objective);

export const lampDetail: ObjectiveDetail = {
  objective: lampReturn,
  origin: {
    text: "Send that lamp back for me and stay on it until the money is there.",
    at: "2026-03-01T09:25:00.000Z",
    isSpoken: true,
  },
};

/** The time at which all of this is shown. */
export const SHOWN_AT = "2026-03-05T11:30:00.000Z";

const { waitingFor: _, every: __, lastCheck: ___, failedChecks: ____, ...lamp } = lampReturn;
const fact = (id: string, text: string, day: number, kind: "web" | "mail" = "web") => ({
  ...stamp,
  id,
  text,
  sources: [{ kind, name: kind === "web" ? "movers.example" : "Landlord" }],
  at: `2026-02-${day}T09:00:00.000Z`,
});
const step = (
  id: string,
  text: string,
  status: Objective["steps"][number]["status"],
  rest: Partial<Objective["steps"][number]> = {},
): Objective["steps"][number] => ({
  ...stamp,
  id,
  text,
  status,
  dependsOn: [],
  evidence: [],
  outputs: [],
  updatedAt: "2026-03-04T10:00:00.000Z",
  ...rest,
});
const output = (id: string, kind: "message" | "note" | "calendar", text: string) => ({
  ...learned(text),
  id,
  kind,
});

/** Long work with an interval by the calendar, whose last check worked. */
const move: Objective = objectiveSchema.parse({
  ...lamp,
  id: "move",
  state: "active",
  title: "Organise the move to the new flat",
  goal: "Everything is in the new flat by the end of March, and the old one is handed over.",
  until: "2026-03-31T16:00:00.000Z",
  every: { cron: "0 8 * * 1-5", timezone: "Europe/Berlin" },
  nextWakeAt: "2026-03-06T07:00:00.000Z",
  lastCheck: {
    ...learned("Two movers have answered"),
    at: "2026-03-05T07:01:00.000Z",
    runId: "run-9",
    outcome: "completed",
  },
  latest: {
    ...learned("Two of three movers sent an offer. The cheaper one is free on 28 March."),
    at: "2026-03-05T07:02:00.000Z",
  },
  limits: [
    {
      ...stamp,
      id: "budget",
      text: "Up to €900 for the movers",
      spend: { max: 900, currency: "EUR" },
    },
  ],
  evidence: [
    fact("date", "The new flat is free from 25 March", 10, "mail"),
    fact("handover", "The old flat is handed over on 30 March", 11, "mail"),
    { ...fact("lift", "The new house has a lift", 12), correctedBy: "stairs" },
    fact("stairs", "The new house has no lift, and the flat is on the third floor", 20, "mail"),
    fact("offer-a", "Harbour Movers ask €780", 24),
    fact("offer-b", "Quick Boxes ask €860", 25),
  ],
  steps: [
    step("measure", "Measure the furniture", "done", {
      notes: { ...stamp, text: "The wardrobe has to be taken apart" },
    }),
    step("list", "Write the list of what comes along", "done", {
      outputs: [output("o1", "note", "The list has 34 items")],
    }),
    step("ask", "Ask three movers for an offer", "done", {
      dependsOn: ["list"],
      evidence: ["lift", "date"],
      outputs: [
        output("o2", "message", "Wrote to Harbour Movers and Quick Boxes"),
        output("o3", "message", "Wrote to Van & Friends"),
      ],
    }),
    step("post", "Order the forwarding of the post", "done"),
    step("power", "Tell the power company", "done", { evidence: ["handover"] }),
    step("internet", "Move the internet contract", "done"),
    step("boxes", "Get boxes", "done"),
    step("choose", "Choose the movers", "in_progress", {
      dependsOn: ["ask"],
      evidence: ["offer-a", "offer-b"],
    }),
    step("parking", "Reserve a parking space for the van", "blocked", {
      dependsOn: ["choose"],
      notes: {
        ...stamp,
        text: "The town only takes requests once the day of the move is fixed",
      },
    }),
    step("kitchen", "Pack the kitchen", "pending"),
    step("handover", "Hand over the old flat", "pending", {
      dependsOn: ["parking"],
      evidence: ["handover"],
    }),
  ],
} satisfies Objective);

const asked = (text: string, at: string, isSpoken = false) => ({ text, at, isSpoken });

/** One objective in each state that the page can show. */
export const objectiveScenes = {
  waiting: lampDetail,
  "needs-you": {
    objective: {
      ...lamp,
      state: "waiting",
      nextWakeAt: undefined,
      waitingFor: {
        ...learned(
          "The shop offers a voucher of €55 instead of the €48. Do you want the voucher or the money?",
        ),
        kind: "owner",
      },
    },
    origin: lampDetail.origin,
  },
  removed: {
    objective: {
      ...lampReturn,
      origin: null,
      isUnconfirmed: true,
      nextWakeAt: undefined,
      lastCheck: undefined,
      failedChecks: undefined,
      waitingFor: {
        ...learned("What started this was removed. Should it go on?"),
        by: "overseer",
        from: [],
        sources: [],
        kind: "owner",
      },
    },
    origin: null,
  },
  "removed-question": {
    objective: {
      ...lampReturn,
      isUnconfirmed: true,
      nextWakeAt: undefined,
      lastCheck: undefined,
      failedChecks: undefined,
      waitingFor: { ...learned("Do you want the voucher or the money?"), kind: "owner" },
    },
    origin: lampDetail.origin,
  },
  paused: {
    objective: {
      ...lampReturn,
      isPaused: true,
      nextWakeAt: undefined,
      lastCheck: undefined,
      failedChecks: undefined,
    },
    origin: lampDetail.origin,
  },
  "many-steps": {
    objective: move,
    origin: asked(
      "Can you keep an eye on everything for the move? I keep forgetting half of it.",
      "2026-02-09T18:20:00.000Z",
    ),
  },
  done: {
    objective: {
      ...lamp,
      state: "done",
      nextWakeAt: undefined,
      latest: undefined,
      steps: lamp.steps.map((one) => ({ ...one, status: "done" as const })),
      result: learned("The €48 arrived on the account."),
      endedAt: "2026-03-04T15:00:00.000Z",
    },
    origin: lampDetail.origin,
  },
  stopped: {
    objective: {
      ...lamp,
      state: "stopped",
      nextWakeAt: undefined,
      latest: undefined,
      evidence: [],
      result: learned("You kept the lamp after all."),
      endedAt: "2026-02-20T15:00:00.000Z",
    },
    origin: lampDetail.origin,
  },
} satisfies Record<string, ObjectiveDetail>;

export const objectiveList: ObjectiveSummary[] = [
  {
    id: "concert",
    state: "active",
    title: "Get tickets for the harbour concert",
    latest: "The sale starts on Friday at ten.",
    nextWakeAt: "2026-03-05T17:00:00.000Z",
    progress: { done: 1, total: 3 },
    updatedAt: "2026-03-03T12:00:00.000Z",
  },
  {
    id: "lamp",
    state: "waiting",
    title: "Return the reading lamp",
    latest: "The parcel is on its way back to the shop.",
    waitingFor: { kind: "person", text: "The shop confirms that the parcel arrived" },
    lastCheck: { at: "2026-03-05T08:01:00.000Z", outcome: "failed" },
    nextWakeAt: "2026-03-06T08:00:00.000Z",
    progress: { done: 2, total: 3 },
    updatedAt: "2026-03-03T10:12:00.000Z",
  },
  {
    id: "bike",
    state: "waiting",
    title: "Find a workshop that repairs old Dutch bicycles before the summer trip",
    waitingFor: { kind: "owner", text: "What started this was removed. Should it go on?" },
    progress: { done: 0, total: 0 },
    updatedAt: "2026-03-02T10:00:00.000Z",
  },
  {
    id: "passport",
    state: "waiting",
    title: "Renew the library card",
    waitingFor: { kind: "event", text: "The library opens again" },
    isPaused: true,
    progress: { done: 1, total: 2 },
    updatedAt: "2026-03-02T09:00:00.000Z",
  },
  {
    id: "gift",
    state: "done",
    title: "Buy a gift for Jonas",
    latest: "The puzzle arrived and is wrapped.",
    isResultCorrected: true,
    progress: { done: 4, total: 4 },
    updatedAt: "2026-02-20T15:00:00.000Z",
    endedAt: "2026-02-20T15:00:00.000Z",
  },
];

export const objectivesApi = (overrides: Partial<ObjectivesPanelApi> = {}): ObjectivesPanelApi => ({
  list: async () => objectiveList,
  read: async () => lampDetail,
  update: async () => ({ ok: true, objective: lampReturn }),
  pause: async () => ({ ok: true, objective: lampReturn }),
  end: async () => ({ ok: true, objective: lampReturn }),
  ...overrides,
});
