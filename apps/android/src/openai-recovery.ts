export function openAiRecoveredResultEvents(information: string) {
  const normalized = information.trim();
  if (!normalized) throw new Error("Recovered result is empty");
  return [
    {
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: `Read this recovered operator result aloud exactly: ${normalized}`,
          },
        ],
      },
    },
    { type: "response.create", response: { output_modalities: ["audio"] } },
  ] as const;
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
