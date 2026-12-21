export type CameraPreference = "auto" | "device" | "shared";

export type CameraAccess =
  | { granted: true; synthetic?: boolean; shared?: true }
  | { granted: false; reason: string };

/** The parts of Electron's systemPreferences used for macOS camera permission. */
export interface CameraAccessPreferences {
  getMediaAccessStatus(mediaType: "camera"): string;
  askForMediaAccess(mediaType: "camera"): Promise<boolean>;
}

export const CAMERA_DENIED_REASON =
  "Overseer can't use the camera. Turn it on in System Settings › Privacy & Security › Camera, then try again.";

/**
 * On macOS, ask for camera access through the system prompt the first time and report a clear
 * fix when it was denied. Other platforms grant access through Chromium's own handler.
 *
 * `synthetic` is the scripted-run mode, where a script supplies the stream and the operating
 * system is never asked.
 */
export async function resolveCameraAccess(options: {
  platform: NodeJS.Platform;
  preferences: CameraAccessPreferences;
  synthetic: boolean;
  source?: CameraPreference;
  /** Only supplied for calls on this computer's daemon. Never used for enrollment. */
  prepareShared?: () => Promise<boolean>;
}): Promise<CameraAccess> {
  const { platform, preferences, synthetic } = options;
  if (options.source === "shared")
    return synthetic
      ? { granted: true, shared: true, synthetic: true }
      : { granted: true, shared: true };
  if (synthetic) return { granted: true, synthetic: true };
  if (options.source === "auto" && options.prepareShared) {
    try {
      if (await options.prepareShared()) return { granted: true, shared: true };
    } catch {
      return {
        granted: false,
        reason: "Could not check Cam Kontrol. Retry or select a camera source in Settings.",
      };
    }
  }
  if (platform !== "darwin") return { granted: true };
  const status = preferences.getMediaAccessStatus("camera");
  if (status === "granted") return { granted: true };
  if (status === "not-determined" && (await preferences.askForMediaAccess("camera")))
    return { granted: true };
  return { granted: false, reason: CAMERA_DENIED_REASON };
}
