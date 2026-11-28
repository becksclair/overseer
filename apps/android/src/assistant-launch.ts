export type AssistantLaunchConsumption = {
  invoked: boolean;
  launch: boolean;
};

export type VisibilityDocument = Pick<
  Document,
  "hidden" | "addEventListener" | "removeEventListener"
>;

export type VoicePhase = "idle" | "permission" | "connecting" | "active" | "ending";

export function waitForDocumentVisible(
  doc: VisibilityDocument,
  isSuspended: () => boolean,
  timeoutMs = 1_500,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || isSuspended()) return Promise.resolve(false);
  if (!doc.hidden) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (visible: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      doc.removeEventListener("visibilitychange", onVisibility);
      signal?.removeEventListener("abort", onAbort);
      resolve(visible);
    };
    const onAbort = () => finish(false);
    const onVisibility = () => {
      if (signal?.aborted || isSuspended()) finish(false);
      else if (!doc.hidden) finish(true);
    };
    const timer = setTimeout(
      () => finish(!doc.hidden && !isSuspended() && !signal?.aborted),
      timeoutMs,
    );
    doc.addEventListener("visibilitychange", onVisibility);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function coordinateWarmAssistantResume(options: {
  document: VisibilityDocument;
  isSuspended: () => boolean;
  signal?: AbortSignal;
  resuming: boolean;
  voicePhase: () => VoicePhase;
  consume: () => Promise<AssistantLaunchConsumption>;
  startAssistantVoice: () => boolean;
  awaitEnding: () => Promise<void>;
  reconnectThread: () => Promise<void>;
  visibilityTimeoutMs?: number;
}) {
  const cancelled = () => options.signal?.aborted === true || options.isSuspended();
  const visible = await waitForDocumentVisible(
    options.document,
    options.isSuspended,
    options.visibilityTimeoutMs,
    options.signal,
  );
  if (cancelled()) return;

  let launch = false;
  try {
    ({ launch } = await options.consume());
  } catch {
    if (cancelled()) return;
    await recoverIdleControl(options);
    return;
  }
  if (cancelled()) return;
  if (visible && launch && options.startAssistantVoice()) return;
  // When !launch, native consumeAssistantLaunch() already armed scheduleResume(true) if resuming.
  if (!launch && options.resuming) return;
  await recoverIdleControl(options);
}

async function recoverIdleControl(
  options: Pick<
    Parameters<typeof coordinateWarmAssistantResume>[0],
    "voicePhase" | "awaitEnding" | "reconnectThread" | "isSuspended" | "signal"
  >,
) {
  const phase = options.voicePhase();
  if (phase !== "active" && phase !== "connecting") {
    await options.awaitEnding();
    if (options.signal?.aborted || options.isSuspended()) return;
    await options.reconnectThread();
  }
}

export async function coordinateStartupAssistantLaunch(options: {
  enrolled: boolean;
  voicePhase: () => VoicePhase;
  consume: () => Promise<AssistantLaunchConsumption>;
  markAppReady: () => void;
  onUnenrolled: () => void;
  onEnrolledReady: () => void;
  offerLocation: () => Promise<void>;
  readLocation: () => void;
  loadBackgroundReads: (includeCatalog: boolean) => Promise<void>;
  startBackgroundReads: (includeCatalog: boolean) => void;
  offerNotifications: () => Promise<void>;
  startAssistantVoice: () => boolean;
}) {
  const { invoked, launch } = await options
    .consume()
    .catch((): AssistantLaunchConsumption => ({ invoked: false, launch: false }));
  options.markAppReady();
  if (!options.enrolled) {
    if (!invoked) await options.offerLocation();
    options.onUnenrolled();
    return;
  }
  options.onEnrolledReady();
  if (invoked) {
    if (launch) {
      const started = options.startAssistantVoice();
      options.readLocation();
      options.startBackgroundReads(!started);
    } else {
      options.readLocation();
      options.startBackgroundReads(true);
    }
    return;
  }
  await options.offerLocation();
  await options.loadBackgroundReads(true);
  if (options.voicePhase() === "idle") await options.offerNotifications();
}
