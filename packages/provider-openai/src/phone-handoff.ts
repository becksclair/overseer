/** How each of them begins, also those that an earlier version has stored. */
const HANDOFF = "Phone call handoff from live voice assistant.";
const PHONE_HANDOFF = `${HANDOFF} Inspect the call dialogue and what you were told about this call, execute only the tools currently authorized for this call's trust state as needed, and reply concisely with the verified result or action taken.`;
const CALLER = "Caller: ";
const PHONE_DIALOGUE = "\n\nCall dialogue so far:\n";

/** The request that hands over what was said on a phone call, and the keys that were pressed on it. */
export const phoneHandoff = (dialogue: readonly string[], keys: readonly string[] = []): string => {
  const lines = [...dialogue, ...keys.map((key) => `Keypad: ${key}`)];
  return PHONE_HANDOFF + (lines.length > 0 ? PHONE_DIALOGUE + lines.join("\n") : "");
};

/** What was said, line by line, if this is such a request. */
export const phoneHandoffDialogue = (instruction: string): string | undefined =>
  instruction.startsWith(HANDOFF)
    ? instruction.split(PHONE_DIALOGUE).slice(1).join(PHONE_DIALOGUE)
    : undefined;

/** What the person on the line had said last when it was handed over. */
export const lastWordsOfCaller = (instruction: string): string | undefined =>
  phoneHandoffDialogue(instruction)
    ?.split("\n")
    .findLast((line) => line.startsWith(CALLER))
    ?.slice(CALLER.length);

/** Whether one of several requests, a line or more each, is such a one. */
export const hasPhoneHandoff = (requests: string): boolean => requests.includes(HANDOFF);
