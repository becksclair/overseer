import { z } from "zod";
import type { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import type { PhoneLineControlBridge } from "./phone-line-control.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";
import { isEnrolledOwnerNumber, normalizeE164PhoneNumber } from "./phone-trust-gate.ts";

export const restaurantRehearsalSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(256),
  expectedRevision: z.number().int().nonnegative(),
  destination: z.string().regex(/^\+[1-9]\d{6,14}$/),
});

export type RestaurantRehearsalRequest = z.infer<typeof restaurantRehearsalSchema>;

export const rehearsalGoal =
  "Pregunta cuánto cuesta una paella de marisco para dos, el mínimo y con cuánta antelación hay que avisar. Solo consulta, sin compromiso.";

export const restaurantInstructions = [
  "Simulación telefónica en español. Eres Dani, de La Barraca del Puerto, un restaurante ficticio.",
  "Al descolgar di «La Barraca, buenas, soy Dani» y espera. Habla con naturalidad, una frase breve cada vez.",
  "Si preguntan por paella de marisco, di que son veintidós euros por persona, mínimo dos.",
  "Si preguntan por el encargo, pide una hora de antelación. Para dos son cuarenta y cuatro euros en total.",
  "No aceptes reservas, no pidas datos, no uses herramientas ni hables de terceros. Despídete cuando termine la consulta.",
].join(" ");

type Settings = Pick<
  PhoneLineSettingsRecord,
  "revision" | "ownerPhoneNumbers" | "ownerNumberTestBypass"
>;

export class RestaurantRehearsal {
  private pending?: {
    claim: (deviceId: string, callId: string, caller?: string | null) => Promise<boolean>;
    cancel: () => void;
  };

  close() {
    this.pending?.cancel();
  }

  async claim(deviceId: string, callId: string, caller?: string | null) {
    return this.pending?.claim(deviceId, callId, caller) ?? false;
  }

  async start(
    request: RestaurantRehearsalRequest,
    bridge: PhoneLineControlBridge,
    settings: () => Settings,
    errands: OutboundErrandOrchestrator,
  ) {
    const { destination, sessionId, expectedRevision } = request;
    const inbound = bridge.fullLineDeviceId();
    const outbound = bridge.outboundCompanionDeviceId();
    const line = settings();
    const owner = normalizeE164PhoneNumber(line.ownerPhoneNumbers[0]);
    if (
      !inbound ||
      !outbound ||
      inbound === outbound ||
      line.ownerPhoneNumbers.length !== 1 ||
      !owner ||
      line.ownerNumberTestBypass ||
      isEnrolledOwnerNumber(destination, line.ownerPhoneNumbers)
    ) {
      throw new Error("Require two pinned phones, one enrolled caller and normal verification");
    }
    const current = () =>
      settings().revision === expectedRevision &&
      inbound === bridge.fullLineDeviceId() &&
      outbound === bridge.outboundCompanionDeviceId();
    const ready = () =>
      current() &&
      [inbound, outbound].every((deviceId) => {
        const { connected, callState } = bridge.snapshot({ kind: "device", deviceId });
        return (
          connected &&
          callState?.nativeAudio?.available &&
          (callState.state === "idle" || callState.state === "ended")
        );
      });
    if (this.pending || !ready())
      throw new Error("Check phone assignments, idle lines and native audio");

    const lifetimeMs = 90_000;
    const expires = performance.now() + lifetimeMs;
    const paired = Promise.withResolvers<void>();
    let dispatched = false;
    let acknowledgedId: string | undefined;
    let outgoingId: string | undefined;
    let ringingId: string | undefined;
    let incomingId: string | undefined;
    const cancel = () => {
      clearTimeout(timer);
      unsubscribe();
      paired.resolve();
      if (this.pending?.cancel === cancel) this.pending = undefined;
    };
    const timer = setTimeout(cancel, lifetimeMs);
    const checkPair = () => {
      if (!acknowledgedId || !outgoingId) return;
      if (outgoingId !== acknowledgedId) cancel();
      else if (incomingId) paired.resolve();
    };
    const unsubscribe = bridge.onCallStateChange((event) => {
      if (!dispatched) return;
      if (bridge.currentCallState(outbound) === event) {
        if (
          event.direction !== "outbound" ||
          event.callerNumber !== destination ||
          !event.callId ||
          (outgoingId && event.callId !== outgoingId) ||
          !["dialing", "active"].includes(event.state)
        ) {
          if (outgoingId || event.state !== "idle") cancel();
          return;
        }
        outgoingId = event.callId;
      }
      if (bridge.currentCallState(inbound) === event) {
        // TelephonyCallback may report ringing before InCallService supplies the caller and ID.
        if (
          !incomingId &&
          event.direction === "inbound" &&
          event.state === "ringing" &&
          (event.callerNumber === null || !event.callId) &&
          (event.callerNumber === null || event.callerNumber === owner)
        ) {
          if (event.callId && !event.callId.startsWith("telephony-")) {
            if (ringingId && ringingId !== event.callId) return cancel();
            ringingId = event.callId;
          }
          return;
        }
        if (
          event.direction !== "inbound" ||
          event.callerNumber !== owner ||
          !event.callId ||
          (ringingId && event.callId !== ringingId) ||
          (incomingId && event.callId !== incomingId) ||
          !["ringing", "active"].includes(event.state)
        ) {
          if (ringingId || incomingId || event.state !== "idle") cancel();
          return;
        }
        incomingId = event.callId;
      }
      checkPair();
    });
    this.pending = {
      cancel,
      claim: async (deviceId, callId, caller) => {
        if (
          !dispatched ||
          deviceId !== inbound ||
          !callId ||
          (caller != null && normalizeE164PhoneNumber(caller) !== owner)
        )
          return false;
        // The media request and cellular state upload use independent connections.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          paired.promise,
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 2000);
          }),
        ]);
        clearTimeout(timeout);
        if (
          this.pending?.cancel !== cancel ||
          callId !== incomingId ||
          !outgoingId ||
          outgoingId !== acknowledgedId ||
          !current() ||
          performance.now() >= expires
        )
          return false;
        cancel();
        return true;
      },
    };
    try {
      const result = await errands.executeOutboundErrand(
        sessionId,
        {
          venueName: "La Barraca del Puerto (simulación)",
          goal: rehearsalGoal,
          phoneNumber: destination,
          targetLanguage: "es-ES",
          targetDeviceRole: "outbound_companion",
          policy: { maxRetryAttempts: 0 },
        },
        undefined,
        {
          rehearsal: {
            onDispatch: () => {
              dispatched = true;
            },
          },
          canCommit: () =>
            this.pending?.cancel === cancel && performance.now() < expires && ready(),
        },
      );
      if (result.status !== "dialing") {
        throw new Error(
          result.status === "unavailable" ? result.reason : "Rehearsal could not start",
        );
      }
      acknowledgedId = result.callId;
      if (!acknowledgedId) {
        throw new Error(
          "Dial accepted without a native call ID. Rehearsal disarmed. Do not redial.",
        );
      }
      checkPair();
      if (this.pending?.cancel !== cancel || !current() || performance.now() >= expires) {
        throw new Error("Dial accepted but the rehearsal was cancelled. Do not redial.");
      }
      return { status: result.status, errandId: result.errandId };
    } catch (error) {
      cancel();
      throw error;
    }
  }
}
