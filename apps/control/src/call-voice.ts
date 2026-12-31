import { type Basis, NOTHING } from "./call-reads.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";

type Voice = NonNullable<OperatorRuntimeOptions["openAiRealtime"]>;

/** The ways to give words to a call that is up. */
const TELLING = [
  "sendFunctionOutput",
  "addBackground",
  "noteWatch",
  "enqueueIdleNudge",
  "deliverVisualAnswer",
  "deliverPhoneWhisper",
  "giveReading",
] as const satisfies readonly (keyof Voice)[];
type Telling = (typeof TELLING)[number];

/**
 * What else a call is asked for. The words that `createCall` starts with are recorded by its
 * `CallOffer`, and `updateSessionInstructions` gives only standing rules and words of the daemon.
 */
type Other =
  | "createCall"
  | "updateSessionInstructions"
  | "armVisualSnapshot"
  | "bindVisualTurnGeneration"
  | "callStateSnapshot"
  | "cancelPendingAnalysisSwap"
  | "clearVisualSnapshot"
  | "closeAll"
  | "closeCall"
  | "desktopSpeechEnded"
  | "desktopSpeechStarted"
  | "finishPhoneSpeech"
  | "finishPhoneTranscript"
  | "followLateResult"
  | "followResult"
  | "forgetConversation"
  | "hasPendingAnalysisSwap"
  | "hasUnsettledTurns"
  | "hangUpFailed"
  | "holdsResults"
  | "downSince"
  | "isAnalysisMode"
  | "isCallActive"
  | "isPrivateHandoff"
  | "keysFailed"
  | "keysSettled"
  | "lastHiddenReply"
  | "leaveWork"
  | "noteVideoTransmitting"
  | "pauseMenuKeys"
  | "offerAndroidScreen"
  | "ownerSpeech"
  | "ownerSpeechPending"
  | "ownerUnlocked"
  | "phoneCutOff"
  | "phoneRequest"
  | "pressingKeys"
  | "reachOf"
  | "recordCallsEnabled"
  | "requestCallEnd"
  | "scrubDialogueTurn"
  | "setAnalysisMode"
  | "setCallClosedObserver"
  | "setCausalObserver"
  | "setLooksObserver"
  | "setMemoryObserver"
  | "setOwnerBriefingCoverage"
  | "subscribeAnalysisTelemetry"
  | "waitForTurnEligibility"
  | "waitUntilConnected";

type Call = { voiceSessionId: string; providerSessionId: string };
/** Required, so that no words reach a call without a record. A function is asked as they go out. */
type Resting = { restsOn: Basis | (() => Basis) };
type Recorded<Tell> = Tell extends (input: infer Input) => infer Result
  ? (input: Input & Call & Resting) => Result
  : Tell;
/**
 * The voice as the daemon uses it. A method of the gateway that is in neither list is missing here,
 * so whoever adds one has to say whether it tells a call something.
 */
export type RecordedVoice = Pick<Voice, Other> & {
  [Name in keyof Pick<Voice, Telling>]: Recorded<Voice[Name]>;
};

type Input = Call &
  Resting & {
    isCurrent?: () => boolean;
    toSay?: () => string | undefined;
  };

/**
 * Has everything that a call is told recorded right before it goes out. If `record` returns false,
 * nothing is told.
 */
export function recordedVoice(
  voice: Voice,
  record: (call: Call, basis: Basis) => boolean,
): RecordedVoice {
  const tells: ReadonlySet<string | symbol> = new Set(TELLING);
  return new Proxy(voice, {
    get(target, name) {
      const method = Reflect.get(target, name, target);
      if (typeof method !== "function") return method;
      if (!tells.has(name)) return method.bind(target);
      return ({ restsOn, ...input }: Input) => {
        if (restsOn === NOTHING) return method.call(target, input);
        const isRecorded = () => record(input, typeof restsOn === "function" ? restsOn() : restsOn);
        const { isCurrent, toSay } = input;
        // It can wait, and is asked about once it is sure to go out.
        if (name === "addBackground")
          return method.call(target, {
            ...input,
            isCurrent: () => (isCurrent?.() ?? true) && isRecorded(),
          });
        if (!isRecorded()) {
          if (name !== "sendFunctionOutput") return false;
          return Promise.reject(new Error("What the call is told could not be recorded"));
        }
        return method.call(target, {
          ...input,
          // The thread can have read more by then.
          ...(toSay && {
            toSay: () => {
              const words = toSay();
              return words !== undefined && isRecorded() ? words : undefined;
            },
          }),
        });
      };
    },
  }) as unknown as RecordedVoice;
}
