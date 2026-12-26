import type { AnalysisCompanionView } from "@overseer/protocol";
import type { ControlMessage } from "./control-messages.ts";

export interface AnalysisModeControlResult {
  active: boolean;
}

export interface AnalysisModeSelectInput {
  requestId?: string;
  analysisEpoch: number;
  turnId: string | null;
  view?: AnalysisCompanionView;
}

export interface AnalysisModeControlOptions {
  timeoutMs?: number;
  createId?: () => string;
}

export interface AnalysisModeControl {
  set(active: boolean, forget?: boolean): Promise<AnalysisModeControlResult>;
  select(input: AnalysisModeSelectInput): Promise<void>;
  handleResult(message: Record<string, unknown>): boolean;
  rejectPending(reason: string): void;
  pendingCount(): number;
}

const DEFAULT_TIMEOUT_MS = 8_000;

export function createAnalysisModeControl(
  send: (message: ControlMessage) => Promise<void>,
  options: AnalysisModeControlOptions = {},
): AnalysisModeControl {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createId = options.createId ?? (() => crypto.randomUUID());
  const pending = new Map<
    string,
    {
      resolve: (value: AnalysisModeControlResult) => void;
      reject: (reason: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const settleDelete = (requestId: string) => {
    const entry = pending.get(requestId);
    if (!entry) return undefined;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    return entry;
  };

  return {
    async set(active, forget) {
      const requestId = createId();
      const response = new Promise<AnalysisModeControlResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("Analysis mode request timed out"));
        }, timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
      });

      const payload = {
        type: "analysis-mode.set" as const,
        requestId,
        active,
        ...(forget !== undefined ? { forget } : {}),
      };

      try {
        await send(payload);
      } catch (error) {
        const entry = settleDelete(requestId);
        // Prevent an unhandled rejection if response already has a rejection handler attached below.
        void response.catch(() => undefined);
        const failure =
          error instanceof Error ? error : new Error("Failed to send analysis mode request");
        entry?.reject(failure);
        throw failure;
      }

      return response;
    },

    async select(input) {
      const requestId = input.requestId ?? createId();
      const payload = {
        type: "analysis-mode.select" as const,
        requestId,
        analysisEpoch: input.analysisEpoch,
        turnId: input.turnId,
        ...(input.view !== undefined ? { view: input.view } : {}),
      };
      await send(payload);
    },

    handleResult(message) {
      if (message.type === "analysis-mode.select.result") return true;
      if (message.type !== "analysis-mode.result") return false;
      const requestId = typeof message.requestId === "string" ? message.requestId : "";
      const entry = settleDelete(requestId);
      if (!entry) return true;
      if (message.ok === true && typeof message.active === "boolean") {
        entry.resolve({ active: message.active });
      } else {
        const reason =
          typeof message.reason === "string" && message.reason.trim().length > 0
            ? message.reason
            : "Analysis mode request failed";
        entry.reject(new Error(reason));
      }
      return true;
    },

    rejectPending(reason) {
      const error = new Error(reason);
      for (const [requestId, entry] of pending) {
        pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    },

    pendingCount() {
      return pending.size;
    },
  };
}
