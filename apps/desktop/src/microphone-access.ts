export type MicrophoneAccess = { granted: true } | { granted: false; reason: string };

/** The parts of Electron's systemPreferences used for macOS microphone permission. */
export interface MediaAccessPreferences {
  getMediaAccessStatus(mediaType: "microphone"): string;
  askForMediaAccess(mediaType: "microphone"): Promise<boolean>;
}

export const MICROPHONE_DENIED_REASON =
  "Overseer can't use the microphone. Turn it on in System Settings › Privacy & Security › Microphone, then start voice again.";

/**
 * On macOS, ask for microphone access through the system prompt the first time and report a
 * clear fix when it was denied. Other platforms grant access through Chromium's own handler.
 */
export async function resolveMicrophoneAccess(
  platform: NodeJS.Platform,
  preferences: MediaAccessPreferences,
): Promise<MicrophoneAccess> {
  if (platform !== "darwin") return { granted: true };
  const status = preferences.getMediaAccessStatus("microphone");
  if (status === "granted") return { granted: true };
  if (status === "not-determined" && (await preferences.askForMediaAccess("microphone")))
    return { granted: true };
  return { granted: false, reason: MICROPHONE_DENIED_REASON };
}
