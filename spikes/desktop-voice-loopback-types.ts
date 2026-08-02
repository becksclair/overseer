export type DesktopResult = {
  pass: boolean;
  scenario?: string;
  connectedMs?: number;
  responseStartedMs?: number;
  acknowledgement?: {
    requested: number;
    count: number;
    audioNonEmpty: boolean;
    playbackCompletedAt: number;
    executionRequestedAt: number;
    failed: boolean;
  };
  voiceState?: {
    pass: boolean;
    bounded: boolean;
    timestampsValid: boolean;
    speakingObserved: boolean;
    completed: boolean;
    transitionCount: number;
    states: string[];
  };
  rendererErrors?: number;
  endErrors?: number;
  semanticState?: string;
  observed?: {
    defaults: Record<string, string>;
    session: Record<string, string>;
    errors: number;
  };
  delegation?: {
    accepted: number;
    assistantFinal: number;
    completed: number;
    correlated: boolean;
    ordered: boolean;
  };
  bargeIn?: {
    speechStarted: boolean;
    audioCleared: boolean;
    responseCancelled: boolean;
    clearMs: number;
    operatorContinued: boolean;
    speechStartedAt: number;
  };
  cancellation?: {
    accepted: number;
    cancelCommands: number;
    cancelled: number;
    completed: number;
    correlated: boolean;
    spokenAfterDurable: boolean;
  };
  steering?: {
    accepted: number;
    assistantFinal: number;
    completed: number;
    uniqueTask: boolean;
    finalReflectsSteer: boolean;
    ordered: boolean;
  };
  approval?: {
    accepted: number;
    required: number;
    responses: number;
    completed: number;
    correlated: boolean;
    promptPreserved: boolean;
    ordered: boolean;
    markerAbsentBeforeApproval: boolean;
    markerExistsAfterApproval: boolean;
  };
  question?: {
    accepted: number;
    required: number;
    responsesBeforeAnswer: number;
    responses: number;
    completed: number;
    correlated: boolean;
    answersPreserved: boolean;
    structurePreserved: boolean;
    ordered: boolean;
  };
  coding?: {
    accepted: number;
    progress: number;
    approvals: number;
    completed: number;
    correlated: boolean;
    artifactChanged: boolean;
    targetedTestPassed: boolean;
    terminalNamesArtifactAndTest: boolean;
    approvalRunsTargetedTest: boolean;
    spokenAfterDurable: boolean;
  };
  stage?: string;
  error?: string;
};

export type VoiceTranscriptResult = {
  length: number;
  matches: boolean;
  internalArchitectureLeaked: boolean;
};
