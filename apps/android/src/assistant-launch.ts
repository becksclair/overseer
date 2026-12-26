export type AssistantLaunchConsumption = {
  invoked: boolean;
  launch: boolean;
  captureId?: string;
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
  startAssistantVoice: (captureId?: string) => boolean;
  discardCapture?: (id: string) => void;
  awaitEnding: () => Promise<void>;
  reconnectThread: () => Promise<unknown>;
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

  let result: AssistantLaunchConsumption;
  try {
    result = await options.consume();
  } catch {
    if (cancelled()) return;
    await recoverIdleControl(options);
    return;
  }
  const { launch, captureId } = result;
  if (!cancelled() && visible && launch && options.startAssistantVoice(captureId)) return;
  if (captureId) options.discardCapture?.(captureId);
  if (cancelled()) return;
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
  /** Shows the conversation, unless the assistant gesture starts a call instead. */
  openChat: () => void;
  /** What the owner sees first is there now. The app stays covered until then. */
  showFirstScreen: () => void;
  loadBackgroundReads: () => Promise<void>;
  startBackgroundReads: () => void;
  offerNotifications: () => Promise<void>;
  startAssistantVoice: (captureId?: string) => boolean;
  discardCapture?: (id: string) => void;
}) {
  const { invoked, launch, captureId } = await options
    .consume()
    .catch((): AssistantLaunchConsumption => ({ invoked: false, launch: false }));
  options.markAppReady();
  if (!options.enrolled) {
    options.showFirstScreen();
    if (captureId) options.discardCapture?.(captureId);
    if (!invoked) await options.offerLocation();
    options.onUnenrolled();
    return;
  }
  options.onEnrolledReady();
  if (invoked) {
    const started = launch && options.startAssistantVoice(captureId);
    if (!started) {
      if (launch && captureId) options.discardCapture?.(captureId);
      options.openChat();
    }
    options.showFirstScreen();
    options.readLocation();
    options.startBackgroundReads();
    return;
  }
  options.openChat();
  options.showFirstScreen();
  await options.offerLocation();
  await options.loadBackgroundReads();
  if (options.voicePhase() === "idle") await options.offerNotifications();
}
