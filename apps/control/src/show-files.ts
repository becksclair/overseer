import { z } from "zod";

/** How long the owner's app has to report that it has a file on screen. */
const SEEN_MS = 5_000;

export const showInConversation = {
  name: "show_in_conversation",
  description:
    "Show the owner pictures, videos, sounds or a PDF in this conversation, on the device they are using for it. During a call on their phone, that phone is the screen. What they ask for on the phone line appears in the chat of their app. Their app opens the conversation for it, and nobody else gets anything. Plugins that show things on other screens, such as a TV, do not list this device. In the answer, `onScreen` is true once the app has reported that the owner has it in view. If it is false, the file waits in the conversation.",
  inputSchema: z.strictObject({
    files: z
      .array(z.string().trim().min(1).max(4096))
      .min(1)
      .max(10)
      .describe(
        'For a file on this computer its absolute path, or one that starts with "~/". A general worker can find one whose exact name you do not know. For a file the owner attached in the app its reference, which starts with "overseer-file:". For one on their phone the "phone-file:" reference that find_phone_files gave.',
      ),
  }),
  validateRawArguments: true,
} as const;

export type ShowFilesResult =
  | { kind: "untrusted"; source: "local-files"; data: { shown: string[]; onScreen: boolean } }
  | { kind: "denied"; reason: string };

export const notShown = (reason: string): ShowFilesResult => ({ kind: "denied", reason });

/** Hears each time an app reports how far it has shown a conversation. */
export type SeenListeners = Set<(sessionId: string, throughSequence: number) => void>;

/** Publishes something and waits for the owner's app to report it on screen. */
export function publishAndWatch(
  sessionId: string,
  publish: () => number,
  listeners: SeenListeners,
  signal?: AbortSignal,
  waitMs = SEEN_MS,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let sequence = Number.POSITIVE_INFINITY;
    const done = (seen: boolean) => {
      clearTimeout(timer);
      listeners.delete(listener);
      signal?.removeEventListener("abort", stopped);
      resolve(seen);
    };
    const stopped = () => done(false);
    const listener = (id: string, through: number) => {
      if (id === sessionId && through >= sequence) done(true);
    };
    const timer = setTimeout(stopped, waitMs);
    listeners.add(listener);
    signal?.addEventListener("abort", stopped);
    try {
      sequence = publish();
    } catch (error) {
      reject(error);
      done(false);
    }
  });
}
