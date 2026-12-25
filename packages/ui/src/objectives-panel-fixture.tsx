import {
  objectiveSchema,
  type Objective,
  type ObjectiveDetail,
  type ObjectiveLearned,
  type ObjectiveStamp,
  type ObjectiveSummary,
} from "@overseer/protocol";
import type { ObjectivesPanelApi } from "./objectives-panel.tsx";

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
