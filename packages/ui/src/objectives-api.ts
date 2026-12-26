import type {
  ObjectiveDetail,
  ObjectiveEnd,
  ObjectiveResult,
  ObjectiveSummary,
  ObjectiveUpdate,
} from "@overseer/protocol";

export type ObjectivesPanelApi = {
  list(): Promise<ObjectiveSummary[]>;
  read(id: string): Promise<ObjectiveDetail>;
  update(id: string, request: ObjectiveUpdate): Promise<ObjectiveResult>;
  pause(id: string, request: { expectedRevision: number }): Promise<ObjectiveResult>;
  end(id: string, request: ObjectiveEnd): Promise<ObjectiveResult>;
};
