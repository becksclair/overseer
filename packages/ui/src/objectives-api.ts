import {
  objectiveLimitSchema,
  objectiveSummarySchema,
  objectiveSchema,
  objectiveOriginSchema,
} from "@overseer/protocol";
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
  | { action: "list"; watch?: string; read?: number }
  | { action: "read"; id: string }
  | { action: "update"; id: string; body: ObjectiveUpdate }
  | { action: "pause"; id: string; body: { expectedRevision: number } }
  | { action: "end"; id: string; body: ObjectiveEnd };

export type ObjectiveBridge = (request: ObjectiveRequest) => Promise<unknown>;

function readGoal(value: unknown, reply: object) {
  const goal = objectiveSchema.parse(value);
  if ("agreements" in reply) {
    const agreements = objectiveLimitSchema.array().parse(reply.agreements);
    goal.limits = goal.limits.map((limit) => agreements.find((l) => l.id === limit.id) ?? limit);
  }
  return goal;
}

/** A single owner list feeds both the conversation links and the panel. */
export function createObjectivesFeed(send: ObjectiveBridge, polling?: (needed: boolean) => void) {
  let watch: string | undefined;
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
    const request: ObjectiveRequest = watch
      ? { action: "list", watch, read: mine }
      : { action: "list" };
    const answer = await send(request).catch((error) => {
      if (watch && mine === generation) polling?.(true);
      throw error;
    });
    if (mine !== generation) return list;
    if (watch) {
      const confirmed =
        answer &&
        typeof answer === "object" &&
        "watch" in answer &&
        answer.watch === watch &&
        "enabled" in answer &&
        typeof answer.enabled === "boolean" &&
        "objectives" in answer &&
        Array.isArray(answer.objectives);
      polling?.(!confirmed);
    }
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
      return { ok: true, objective: readGoal(result.objective, result) };
    if (
      "reason" in result &&
      (result.reason === "conflict" || result.reason === "ended") &&
      "current" in result
    )
      return { ok: false, reason: result.reason, current: readGoal(result.current, result) };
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
        objective: readGoal(result.objective, result),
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
    returned() {
      if (watch) void poll();
    },
    changed(id: string) {
      if (id && id === watch) void poll();
    },
    connect(id?: string) {
      connected = true;
      watch = id;
      polling?.(true);
      return poll();
    },
    disconnect() {
      connected = false;
      watch = undefined;
      polling?.(false);
      generation++;
    },
    reset() {
      connected = false;
      watch = undefined;
      polling?.(false);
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
