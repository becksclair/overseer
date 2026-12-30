const PHONE_HANDOFF =
  "Phone call handoff from live voice assistant. Inspect the call dialogue and your active call context/playbooks, execute only the tools currently authorized for this call's trust state as needed, and reply concisely with the verified result or action taken.";
const CALLER = "Caller: ";
const PHONE_DIALOGUE = "\n\nCall dialogue so far:\n";

/** The request that hands over what was said on a phone call, and the keys that were pressed on it. */
export const phoneHandoff = (dialogue: readonly string[], keys: readonly string[] = []): string => {
  const lines = [...dialogue, ...keys.map((key) => `Keypad: ${key}`)];
  return PHONE_HANDOFF + (lines.length > 0 ? PHONE_DIALOGUE + lines.join("\n") : "");
};

/** What was said, line by line, if this is such a request. */
export const phoneHandoffDialogue = (instruction: string): string | undefined =>
  instruction.startsWith(PHONE_HANDOFF)
    ? instruction.slice(PHONE_HANDOFF.length + PHONE_DIALOGUE.length)
    : undefined;

/** What the person on the line had said last when it was handed over. */
export const lastWordsOfCaller = (instruction: string): string | undefined =>
  phoneHandoffDialogue(instruction)
    ?.split("\n")
    .findLast((line) => line.startsWith(CALLER))
    ?.slice(CALLER.length);

/** Whether one of several requests, a line or more each, is such a one. */
export const hasPhoneHandoff = (requests: string): boolean => requests.includes(PHONE_HANDOFF);
