const MAX_VOICE_STATE_TRANSITIONS = 64;

function analyzeVoiceStateLedger(ledger) {
  const transitions = Array.isArray(ledger?.transitions) ? ledger.transitions : [];
  const startedAt = ledger?.startedAt;
  const endedAt = ledger?.endedAt;
  const bounded = ledger?.overflow === false && transitions.length <= MAX_VOICE_STATE_TRANSITIONS;
  const timestampsValid =
    Number.isFinite(startedAt) &&
    Number.isFinite(endedAt) &&
    endedAt >= startedAt &&
    transitions.every(
      (transition, index) =>
        typeof transition?.state === "string" &&
        Number.isFinite(transition.at) &&
        transition.at >= startedAt &&
        transition.at <= endedAt &&
        (index === 0 || transition.at >= transitions[index - 1].at),
    );
  const speakingIndex = transitions.findIndex((transition) => transition.state === "speaking");
  const completed =
    speakingIndex >= 0 &&
    transitions.length > speakingIndex + 1 &&
    transitions.at(-1)?.state !== "speaking";

  return {
    pass: bounded && timestampsValid && speakingIndex >= 0 && completed,
    bounded,
    timestampsValid,
    speakingObserved: speakingIndex >= 0,
    completed,
    transitionCount: transitions.length,
    states: transitions.map((transition) => transition.state),
    firstSpeakingAt: speakingIndex >= 0 ? transitions[speakingIndex].at : undefined,
  };
}

module.exports = { MAX_VOICE_STATE_TRANSITIONS, analyzeVoiceStateLedger };
