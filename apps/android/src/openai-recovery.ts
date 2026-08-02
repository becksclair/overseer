import { openAiTerminalPresentationEvent } from "@overseer/provider-openai";

export function openAiRecoveredResultEvents(
  information: string,
  fence: { voiceSessionId: string; connectionEpoch: number },
) {
  return [openAiTerminalPresentationEvent({ information, ...fence })] as const;
}

function normalizedTranscript(value: string) {
  return value
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, " ")
    .trim();
}

export function openAiTerminalResultWasSpoken(transcript: string) {
  const normalized = normalizedTranscript(transcript);
  return (
    normalized.includes("acceptance target ts") &&
    normalized.includes("acceptance target test ts") &&
    normalized.includes("passed")
  );
}

export async function acknowledgeThenPresentRecoveredOpenAiResult(
  throughCursor: number,
  acknowledge: () => Promise<void>,
  present: () => boolean,
) {
  await acknowledge();
  try {
    return { throughCursor, presented: present() };
  } catch {
    return { throughCursor, presented: false };
  }
}
