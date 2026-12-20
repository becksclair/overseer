export type CameraAccess =
  | { granted: true; synthetic?: boolean }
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
  shared?: boolean;
}): Promise<CameraAccess> {
  const { platform, preferences, synthetic } = options;
  if (synthetic) return { granted: true, synthetic: true };
  if (options.shared || platform !== "darwin") return { granted: true };
  const status = preferences.getMediaAccessStatus("camera");
  if (status === "granted") return { granted: true };
  if (status === "not-determined" && (await preferences.askForMediaAccess("camera")))
    return { granted: true };
  return { granted: false, reason: CAMERA_DENIED_REASON };
}
