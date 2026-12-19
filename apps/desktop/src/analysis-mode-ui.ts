import {
  analysisCompanionRequestSchema,
  type AnalysisActionClientMessage,
  type AnalysisSelectClientMessage,
} from "@overseer/protocol";

/** An HTTP success alone does not establish a private voice session. */
export function requireAnalysisState(body: unknown, active: boolean) {
  if (!body || typeof body !== "object" || !("active" in body) || body.active !== active)
    throw new Error(
      active
        ? "Analysis Mode did not start. Check that call recording is off."
        : "Analysis Mode did not exit.",
    );
}

export {
  createAnalysisModeController,
  isAnalysisModeShortcut,
  type AnalysisModeCallbacks,
  type AnalysisModeController,
  type AnalysisModeElements,
  type AnalysisModeShortcutEvent,
  type AnalysisModeUiState,
} from "@overseer/ui/analysis-mode-ui";

export type DesktopAnalysisSelectValidation =
  | { ok: true; payload: AnalysisSelectClientMessage | AnalysisActionClientMessage }
  | { ok: false; reason: string };

/**
 * Validates an outbound `analysis-mode.select` frame in Electron's `control-send` IPC handler
 * before forwarding it to the daemon control socket.
 */
export function validateDesktopAnalysisSelectMessage(
  message: unknown,
  identity: { sessionId: string; connectionEpoch: number } | undefined,
): DesktopAnalysisSelectValidation {
  if (!identity) {
    return { ok: false, reason: "analysis companion session is not ready" };
  }
  const parsed = analysisCompanionRequestSchema.safeParse(message);
  if (!parsed.success) {
    return { ok: false, reason: "invalid analysis companion selection" };
  }
  if (
    parsed.data.type === "analysis-mode.action" &&
    (identity.sessionId !== parsed.data.sessionId ||
      identity.connectionEpoch !== parsed.data.connectionEpoch)
  )
    return { ok: false, reason: "Stale companion action." };
  return { ok: true, payload: parsed.data };
}
