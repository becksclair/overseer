import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";

export const OPERATOR_AGENT = "overseer" as const;
export const OPERATOR_MODEL = {
  providerID: "openai",
  modelID: "gpt-5.6-terra-fast",
  variant: "medium",
} as const;

export type OperatorTarget = {
  directory: string;
  sessionID: string;
  agent: typeof OPERATOR_AGENT;
  model: typeof OPERATOR_MODEL;
};

export type OperatorAction =
  | { kind: "prompt"; text: string; commandId: string }
  | { kind: "abort"; commandId: string }
  | {
      kind: "permission";
      requestId: string;
      reply: "once" | "always" | "reject";
      commandId: string;
    };

export type OperatorResult =
  | { kind: "accepted"; commandId: string; providerMessageId?: string }
  | { kind: "rejected"; commandId: string; reason: string }
  | { kind: "indeterminate"; commandId: string; reason: string };

export interface OpenCodeOperator {
  readonly target: OperatorTarget;
  readonly client: OpencodeClient;
  dispatch(action: OperatorAction): Promise<OperatorResult>;
  reconcile(commandId: string): Promise<OperatorResult | undefined>;
}

/** The adapter must only bind to this persisted target; it must not auto-create a session. */
export function stableOperatorTarget(directory: string, sessionID: string): OperatorTarget {
  if (!directory || !sessionID) throw new Error("directory and sessionID are required");
  return { directory, sessionID, agent: OPERATOR_AGENT, model: OPERATOR_MODEL };
}
