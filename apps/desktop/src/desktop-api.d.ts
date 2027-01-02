type Availability = { available: true } | { available: false; reason: string };
type SettingsResponse =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number; code?: string; body?: unknown };
type AttachmentMetadata = {
  id: string;
  filename: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
};
type PickedFile = import("./picked-files.ts").PickedFile;

interface Window {
  overseer: {
    app: {
      version(): Promise<string>;
    };
    appearance: {
      set(next: import("./appearance-preference.ts").Appearance): void;
    };
    updates: {
      check(): void;
      restart(): void;
      reportIdleState(state: import("./auto-update-coordinator.ts").DesktopIdleSnapshot): void;
      noteUserActivity(): void;
      onState(listener: (state: import("./mac-release-updater.ts").MacUpdateState) => void): void;
    };
    openLink(url: string): Promise<void>;
    problemReports: {
      defaultModel(): Promise<import("@overseer/protocol").OperatorModelChoice>;
      send(
        report: import("@overseer/protocol").ProblemReportRequest,
      ): Promise<import("@overseer/protocol").ProblemReportResult>;
    };
    /** Each fails with a sentence for the owner. */
    media: {
      /** Only macOS has a share menu that an app can open. */
      hasShareMenu: boolean;
      /** Ends with what to say. */
      save(media: import("./chat-media.ts").ChatMedia): Promise<string>;
      share(media: import("./chat-media.ts").ChatMedia): Promise<undefined>;
      /** Only pictures. */
      read(
        media: import("./chat-media.ts").ChatMedia,
      ): Promise<{ bytes: ArrayBuffer; mime: string }>;
    };
    githubPreview(href: string): Promise<import("@overseer/ui/chat").GithubPreview | null>;
    createCall(
      sdp: string,
      dcid?: import("@overseer/protocol").OwningClientSession["openaiDataChannelId"],
      options?: {
        supportsAnalysisSwap?: boolean;
        desktopAttemptId?: string;
        analysisSwap?: "enter" | "exit";
        swapGeneration?: number;
      },
    ): Promise<
      | { available: true; answerSdp: string }
      | {
          available: false;
          reason: string;
          /** Trying again now cannot help. */ rateLimited?: boolean;
        }
    >;
    reportCallLatency(
      sample: import("@overseer/protocol").CallConnectLatencySample,
    ): Promise<SettingsResponse>;
    endCall(identity: {
      desktopAttemptId?: string;
      sessionId: string;
      connectionEpoch: number;
    }): Promise<SettingsResponse>;
    setAnalysisMode(request: {
      sessionId: string;
      connectionEpoch: number;
      active: boolean;
      forget?: boolean;
    }): Promise<SettingsResponse>;
    voice: {
      microphoneAccess(): Promise<
        { granted: true; synthetic?: boolean } | { granted: false; reason: string }
      >;
    };
    camera: {
      available(): Promise<boolean>;
      access(
        source?: import("./camera-access.ts").CameraPreference,
        cameraId?: string,
      ): Promise<import("./camera-access.ts").CameraAccess>;
      begin(input: {
        shared: boolean;
        cameraId: string;
        sessionId: string;
        connectionEpoch: number;
        /** The same through one voice call, so a stopped follow stays stopped. */
        callId: string;
      }): Promise<{ ok: true } | { ok: false; reason: string }>;
      sharedView(id: string): Promise<import("./cam-kontrol.ts").SharedView | "skip" | "ended">;
      frame(
        frame: import("./camera-frame.ts").CameraFramePayload,
      ): Promise<"accepted" | "refused" | "failed" | "ended">;
      identityHint(input: {
        cameraId: string;
        hint: import("./camera-identity-runtime.ts").CameraIdentityHintPayload;
      }): Promise<{ accepted: boolean }>;
      identityModels(): Promise<{
        landmarkerBytes?: Uint8Array;
        embedderBytes?: Uint8Array;
        embedderModelName?: string;
      }>;
      ownerProfile(): Promise<import("@overseer/camera-vision").OwnerEmbedding | null>;
      saveOwnerProfile(
        embedding: import("@overseer/camera-vision").OwnerEmbedding,
      ): Promise<import("./owner-enrollment.ts").ProfileWriteResult>;
      clearOwnerProfile(): Promise<import("./owner-enrollment.ts").ProfileWriteResult>;
      ownerProfileShared(): Promise<boolean | undefined>;
      shareOwnerProfile(
        enrolledAt: string,
      ): Promise<import("./owner-enrollment.ts").ProfileWriteResult>;
      unshareOwnerProfile(): Promise<import("./owner-enrollment.ts").ProfileWriteResult>;
      followSighting(input: {
        cameraId: string;
        sighting: import("./camera-follow.ts").OwnerSighting | null;
        /** Without a sighting: the owner's head is still in the picture. */
        inSight?: boolean;
      }): Promise<void>;
      followLook(
        input: { cameraId: string } & import("./camera-follow.ts").CameraLook,
      ): Promise<void>;
      followSet(cameraId: string, on: boolean): Promise<void>;
      followEnabled(on: boolean): Promise<void>;
      onFollow(
        listener: (follow: {
          cameraId: string;
          state: import("./camera-follow.ts").CameraFollowState;
          takenOver: boolean;
        }) => void,
      ): () => void;
      end(cameraId: string, reason: string): Promise<void>;
      onStopped(listener: (stopped: { cameraId: string; reason: string }) => void): () => void;
    };
    screenShare: {
      listSources(): Promise<import("./display-media-picker.ts").ScreenShareListSourcesResult>;
      selectSource(
        payload: import("./display-media-picker.ts").ScreenShareSelectSourcePayload,
      ): Promise<import("./display-media-picker.ts").ScreenShareSelectSourceResult>;
      prepareAmbientShare(): Promise<boolean>;
      cancelSwitch(): Promise<boolean>;
      commitActiveSource(): Promise<boolean>;
      discardPendingSource(): Promise<boolean>;
      notifyStopped(): Promise<boolean>;
      onSourceGranted(
        listener: (source: import("./desktop-host-policy.ts").DisplayMediaPickerSource) => void,
      ): () => void;
      onPermissionDenied(listener: (payload: { reason: string }) => void): () => void;
      onNeedsSourceChoice(
        listener: (payload: {
          sources: readonly import("./desktop-host-policy.ts").DisplayMediaPickerSource[];
        }) => void,
      ): () => void;
      onStopRequested(listener: (payload: { reason: string }) => void): () => void;
    };
    service: {
      health(): Promise<{ online: boolean }>;
      /** The address that the app is pointed at. Undefined if the one in the settings cannot be used. */
      address(): Promise<string | undefined>;
    };
    bubble: {
      enter(epoch: number): Promise<Availability>;
      exit(): Promise<Availability>;
      hide(): Promise<Availability>;
      present(presentation: {
        epoch: number;
        activity: import("@overseer/ui").VoiceOrbActivity;
        text: string;
        audio: { low: number; mid: number; high: number; overall: number };
        analysisMode?: boolean;
      }): Promise<Availability>;
      onEndRequest(listener: () => void): () => void;
    };
    settings: {
      capabilities(
        search?: string,
        includeFavorites?: boolean,
        includeBrain?: boolean,
      ): Promise<SettingsResponse>;
      defaults(): Promise<SettingsResponse>;
      updateDefaults(body: unknown): Promise<SettingsResponse>;
      previewVoice(
        options: import("@overseer/protocol").VoicePreviewRequest,
      ): Promise<SettingsResponse>;
      learningStatus(): Promise<import("./learning-status.ts").LearningStatusResult>;
      camera(): Promise<SettingsResponse>;
      updateCamera(body: unknown): Promise<SettingsResponse>;
      memoryCheck(request?: { requestId: string; focus: string }): Promise<SettingsResponse>;
      learnedSkills(): Promise<SettingsResponse>;
      changeLearnedSkill(
        body: import("@overseer/protocol").LearnedSkillChange,
      ): Promise<SettingsResponse>;
      ownWriting(): Promise<SettingsResponse>;
      updateOwnWriting(
        body: import("@overseer/protocol").OwnWritingUpdate,
      ): Promise<SettingsResponse>;
      standingInstructions(): Promise<SettingsResponse>;
      changeStandingInstruction(
        body: import("@overseer/protocol").StandingInstructionChange,
      ): Promise<SettingsResponse>;
      pictures(): Promise<SettingsResponse>;
      savePictures(body: import("@overseer/protocol").PictureChange): Promise<SettingsResponse>;
      workerProfiles(): Promise<SettingsResponse>;
      saveWorkerProfiles(
        body: import("@overseer/protocol").WorkerProfileSettings,
      ): Promise<SettingsResponse>;
      phoneLine(): Promise<SettingsResponse>;
      chooseMainPhone(
        body: import("@overseer/protocol").MainPhoneChoice,
      ): Promise<SettingsResponse>;
      updatePhoneLine(body: unknown): Promise<SettingsResponse>;
    };
    phoneLineLive: {
      getActiveCall(): Promise<SettingsResponse>;
      whisper(body: { instruction: string; sessionId?: string }): Promise<SettingsResponse>;
      hangup(body?: { reason?: string; sessionId?: string }): Promise<SettingsResponse>;
      takeOver(body?: { reason?: string; sessionId?: string }): Promise<SettingsResponse>;
    };
    phoneInbox: {
      getSnapshot(): Promise<SettingsResponse>;
      reply(
        body: import("@overseer/protocol").PhoneDecisionReplyRequest,
      ): Promise<SettingsResponse>;
      review(itemId: string): Promise<SettingsResponse>;
      remove(itemId: string): Promise<SettingsResponse>;
      recording(request: import("@overseer/protocol").RecordingRequest): Promise<SettingsResponse>;
      audio(itemId: string): Promise<SettingsResponse>;
    };
    devices: {
      issueEnrollment(): Promise<SettingsResponse>;
      list(): Promise<SettingsResponse>;
      revoke(deviceId: string): Promise<SettingsResponse>;
    };
    objectives(request: import("@overseer/ui").ObjectiveRequest): Promise<SettingsResponse>;
    sessionPlan: {
      get(sessionId: string): Promise<SettingsResponse>;
      replace(sessionId: string, body: unknown): Promise<SettingsResponse>;
      patchItem(sessionId: string, itemId: string, body: unknown): Promise<SettingsResponse>;
    };
    plugins: {
      apparition(
        input: import("@overseer/protocol").ApparitionRequest,
        key: string,
      ): Promise<SettingsResponse>;
      cancelApparition(key: string): void;
      list(): Promise<SettingsResponse>;
      install(body: import("@overseer/protocol").PluginInstallRequest): Promise<SettingsResponse>;
      uninstall(
        body: import("@overseer/protocol").PluginUninstallRequest,
      ): Promise<SettingsResponse>;
      setEnabled(body: import("@overseer/protocol").PluginEnableRequest): Promise<SettingsResponse>;
      setPermission(
        body: import("@overseer/protocol").PluginPermissionRequest,
      ): Promise<SettingsResponse>;
      setSecretAccess(
        body: import("@overseer/protocol").PluginSecretAccessRequest,
      ): Promise<SettingsResponse>;
      startOAuth(
        body: import("@overseer/protocol").PluginOAuthStartRequest,
      ): Promise<SettingsResponse>;
      disconnectOAuth(
        body: import("@overseer/protocol").PluginOAuthDisconnectRequest,
      ): Promise<SettingsResponse>;
      upsertMarketplace(
        body: import("@overseer/protocol").PluginMarketplaceUpsertRequest,
      ): Promise<SettingsResponse>;
      removeMarketplace(id: string): Promise<SettingsResponse>;
      refreshMarketplace(id: string): Promise<SettingsResponse>;
      openAuthorizationUrl(url: string): Promise<void>;
      listEvents(): Promise<SettingsResponse>;
      refreshEvents(
        body?: import("@overseer/protocol").ConnectorEventsRefreshRequest,
      ): Promise<SettingsResponse>;
      updateEventSubscription(
        id: string,
        body: import("@overseer/protocol").ConnectorEventSubscriptionUpdateRequest,
      ): Promise<SettingsResponse>;
      unsubscribeEvent(id: string): Promise<SettingsResponse>;
    };
    onePassword: {
      get(): Promise<SettingsResponse>;
      update(
        body: import("@overseer/protocol").OnePasswordSettingsUpdate,
      ): Promise<SettingsResponse>;
      testConnection(): Promise<SettingsResponse>;
    };
    usage: {
      call(sessionId: string, callId: string): Promise<SettingsResponse>;
      monthly(month?: string): Promise<SettingsResponse>;
    };
    conversation: {
      page(options: { limit: number; before?: string }): Promise<SettingsResponse>;
      updates(after: string): Promise<SettingsResponse>;
      dictationActive(active: boolean): void;
      onCloseToTray(listener: () => void): void;
      transcribeDictation(
        audio: ArrayBuffer,
        type: string,
        seconds: number,
      ): Promise<SettingsResponse>;
      readAloud(options: import("@overseer/protocol").ReadAloudRequest): Promise<SettingsResponse>;
    };
    history: {
      page(options?: { limit?: number; cursor?: string }): Promise<SettingsResponse>;
      status(): Promise<SettingsResponse>;
      preview(clientId: string, scope: unknown): Promise<SettingsResponse>;
      retry(clientId: string, deletionOperationId: string): Promise<SettingsResponse>;
    };
    /** The app has started the daemon. */
    localCommands: boolean;
    /** The daemon runs on this computer, also as a service. The newest connection decides. */
    isDaemonHere(): boolean;
    commands: {
      list(): Promise<Array<{ label: string; id: string }> | null>;
      preview(id: string): Promise<string | null>;
    };
    windows: {
      /** Whether the daemon can look at a window that the owner picks here. */
      canLook(): boolean;
      list(): Promise<import("./mac-snapshot.ts").MacWindowListResult>;
    };
    attachments: {
      pick(request: {
        existingCount: number;
      }): Promise<{ available: true } | { available: false; reason: string }>;
      /** Uploads a file again that was picked before, over the connection of now. */
      upload(uploadId: string): Promise<PickedFile>;
      remove(attachmentId: string): Promise<SettingsResponse>;
      onUpdate(listener: (file: PickedFile) => void): () => void;
    };
    snapshots: {
      captureRegion(): Promise<Availability>;
      handoffToT3(input: {
        instruction: string;
        snapshotId?: string;
        diagnosis?: string;
      }): Promise<SettingsResponse>;
    };
    t3Watches: {
      threads(): Promise<SettingsResponse>;
      list(): Promise<SettingsResponse>;
      add(input: { threadId: string; label?: string }): Promise<SettingsResponse>;
      remove(threadId: string): Promise<SettingsResponse>;
    };
    connection: {
      get(): Promise<{
        saved: { mode: "local" | "unusable" } | { mode: "remote"; url: string };
        active: { mode: "local" | "unusable" } | { mode: "remote"; url: string };
      }>;
      set(input: { mode: "local" | "remote"; url?: string; token?: string }): Promise<Availability>;
    };
    screen: {
      presence(): Promise<import("./desktop-alerts.ts").ComputerPresence>;
      /** The owner locked the computer or it went to sleep, or it was unlocked. */
      onLockChange(listener: (isLocked: boolean) => void): () => void;
    };
    alerts: {
      /** The owner clicked a notification. */
      onOpen(listener: (target: import("./desktop-alerts.ts").AlertTarget) => void): () => void;
    };
    reminders: {
      list(): Promise<SettingsResponse>;
      ack(itemId: string): Promise<SettingsResponse>;
      resume(reminderId: string, revision: number): Promise<SettingsResponse>;
    };
    watchRules: {
      list(): Promise<SettingsResponse>;
      add(input: {
        name: string;
        source?: "t3" | "build" | "connector" | "any";
        kinds?: readonly string[];
        containsText?: string;
        action: "nudge" | "silent" | "badge";
      }): Promise<SettingsResponse>;
      remove(ruleId: string): Promise<SettingsResponse>;
      clearUnread(): Promise<SettingsResponse>;
    };
    bookmarks: {
      list(): Promise<SettingsResponse>;
      save(input: {
        decisionSummary: string;
        appName?: string;
        windowTitle?: string;
        t3ThreadId?: string;
        t3ThreadTitle?: string;
      }): Promise<SettingsResponse>;
      remove(bookmarkId: string): Promise<SettingsResponse>;
      clear(): Promise<SettingsResponse>;
    };
    control: {
      connect(bootstrap: import("./control-bootstrap.ts").ControlBootstrap): Promise<Availability>;
      send(message: unknown): Promise<{
        sent: boolean;
        duplicate?: boolean;
        uncertain?: boolean;
        reason?: string;
        code?: string;
        outcome?: unknown;
      }>;
      disconnect(): Promise<{ disconnected: boolean }>;
      onMessage(listener: (message: string) => void): () => void;
      onStatus(listener: (message: string) => void): () => void;
    };
  };
}
