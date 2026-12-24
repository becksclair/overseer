/**
 * Preloaded into a test daemon to start a call in the middle of a conversation. While the file named
 * by `OVERSEER_VOICE_OPENING` exists, a new call is created as the daemon creates one that dropped
 * and reconnected, with the turns in that file as what was said before. Nothing else changes.
 */
import { readFileSync } from "node:fs";
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";
import { snapshotWith, type Turn } from "./voice-takes.ts";

const path = process.env.OVERSEER_VOICE_OPENING;

function opening(file: string) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Turn[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

if (path) {
  // A session that was warmed up beforehand knows nothing of the opening.
  process.env.OVERSEER_INSTANT_CONNECT = "0";
  const { prototype } = OpenAiLiveGateway;
  const { createCall } = prototype;
  prototype.createCall = function (input) {
    const turns = opening(path);
    if (!turns?.length) return createCall.call(this, input);
    if (!input.contextSnapshot) throw new Error("There is no snapshot to put the opening in");
    return createCall.call(this, {
      ...input,
      isMediaReconnect: true,
      contextSnapshot: snapshotWith(input.contextSnapshot, turns),
    });
  };
}
