import { objectiveSummarySchema, objectiveSchema, objectiveOriginSchema } from "@overseer/protocol";
import type {
  ObjectiveDetail,
  ObjectiveEnd,
  ObjectiveResult,
  ObjectiveSummary,
  ObjectiveUpdate,
} from "@overseer/protocol";

export type ShowObjectiveMessage = (
  id: string,
  eventId?: string,
) => Promise<"gone" | "unreachable" | (() => boolean)>;

export type ObjectivesPanelApi = {
  list(): Promise<ObjectiveSummary[]>;
  read(id: string): Promise<ObjectiveDetail>;
  update(id: string, request: ObjectiveUpdate): Promise<ObjectiveResult>;
  pause(id: string, request: { expectedRevision: number }): Promise<ObjectiveResult>;
  end(id: string, request: ObjectiveEnd): Promise<ObjectiveResult>;
};

export type ObjectiveRequest =
  | { action: "list" }
  | { action: "read"; id: string }
  | { action: "update"; id: string; body: ObjectiveUpdate }
  | { action: "pause"; id: string; body: { expectedRevision: number } }
  | { action: "end"; id: string; body: ObjectiveEnd };

export type ObjectiveBridge = (request: ObjectiveRequest) => Promise<unknown>;

/** A single owner list feeds both the conversation links and the panel. */
export function createObjectivesFeed(send: ObjectiveBridge) {
  let list: ObjectiveSummary[] = [];
  let generation = 0;
  let connected = false;
  const listeners = new Set<() => void>();
  const publish = (next: ObjectiveSummary[]) => {
    list = next;
    for (const listener of listeners) listener();
  };

  async function refresh() {
    if (!connected) return list;
    const mine = ++generation;
    const answer = await send({ action: "list" });
    if (mine !== generation) return list;
    // Daemons before the switch could return a full list even while the feature was off.
    const enabled =
      answer && typeof answer === "object" && "enabled" in answer && answer.enabled === true;
    const next: ObjectiveSummary[] = [];
    if (enabled && "objectives" in answer && Array.isArray(answer.objectives)) {
      for (const entry of answer.objectives) {
        const parsed = objectiveSummarySchema.safeParse(entry);
        if (parsed.success) next.push(parsed.data);
      }
    }
    publish(next);
    return list;
  }
  // An outage leaves the last known list intact until the next poll or reconnect.
  const poll = () => refresh().catch(() => list);

  async function change(input: ObjectiveRequest): Promise<ObjectiveResult> {
    const result = await send(input);
    if (!result || typeof result !== "object" || !("ok" in result))
      throw new Error("Unable to change the objective.");
    void poll();
    if (result.ok === true && "objective" in result)
      return { ok: true, objective: objectiveSchema.parse(result.objective) };
    if (
      "reason" in result &&
      (result.reason === "conflict" || result.reason === "ended") &&
      "current" in result
    )
      return { ok: false, reason: result.reason, current: objectiveSchema.parse(result.current) };
    throw new Error("This can no longer be changed.");
  }

  const api: ObjectivesPanelApi = {
    list: poll,
    async read(id) {
      const result = await send({ action: "read", id });
      if (
        !result ||
        typeof result !== "object" ||
        !("objective" in result) ||
        !("origin" in result)
      )
        throw new Error("Unable to load the objective.");
      return {
        objective: objectiveSchema.parse(result.objective),
        origin: objectiveOriginSchema.nullable().parse(result.origin),
      };
    },
    update: (id, body) => change({ action: "update", id, body }),
    pause: (id, body) => change({ action: "pause", id, body }),
    end: (id, body) => change({ action: "end", id, body }),
  };
  return {
    api,
    poll,
    snapshot: () => list,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect() {
      connected = true;
      return poll();
    },
    disconnect() {
      connected = false;
      generation++;
    },
    reset() {
      connected = false;
      generation++;
      publish([]);
    },
  };
}

export type ObjectiveLinksSource = Pick<
  ReturnType<typeof createObjectivesFeed>,
  "snapshot" | "subscribe"
> & {
  open(id: string): void;
};
