import type { Provider, SessionOwner, VoiceSettings } from "@overseer/protocol";
import type { Ledger, OperatorBinding } from "./ledger.ts";

/** Start a session whose operator thread already exists, as it does after its first use. */
export function startBoundSession(
  ledger: Ledger,
  sessionId: string,
  provider: Provider,
  owner: SessionOwner,
  binding: OperatorBinding,
  settings?: VoiceSettings,
  androidDeviceId?: string,
): number {
  const epoch = ledger.startSessionConnection(
    sessionId,
    provider,
    owner,
    settings,
    androidDeviceId,
  );
  if (!ledger.bindOperatorThread(binding))
    throw new Error(`Thread ${binding.opencodeSessionId} could not be bound to ${sessionId}`);
  return epoch;
}

/** Reset the session, then create the next generation's thread as its first use would. */
export function resetBoundSession(ledger: Ledger, command: unknown, binding: OperatorBinding) {
  const result = ledger.commitSessionReset(command);
  if (!result.duplicate && !ledger.bindOperatorThread(binding))
    throw new Error(`Thread ${binding.opencodeSessionId} could not be bound after Reset`);
  return result;
}
