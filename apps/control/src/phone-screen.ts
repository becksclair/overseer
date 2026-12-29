import { z } from "zod";

export const lookAtPhoneScreen = {
  name: "look_at_phone_screen",
  description:
    "Ask what is on the phone screen that the owner is sharing on their call. A reader is given the text of that screen and answers from it. It knows nothing else, so ask in full. While the screen is shared it can be asked again.",
  inputSchema: z.strictObject({ question: z.string().trim().min(1).max(2_000) }),
  validateRawArguments: true,
} as const;

export type PhoneScreenAnswer =
  | { kind: "untrusted"; source: "phone-screen"; data: { answer: string } }
  | { kind: "denied"; reason: string };

/** Goes with a request while a screen is on offer. Whether it is about the screen is hers to judge. */
export const PHONE_SCREEN_SHARED = `The owner is sharing their phone screen on their call right now. If this request may be about it, look with \`${lookAtPhoneScreen.name}\`. Nobody has looked at it for this request.`;

export const NO_PHONE_SCREEN: PhoneScreenAnswer = {
  kind: "denied",
  reason:
    "The owner is not sharing their phone screen now. The phone takes a shared screen back after about half a minute, and it ends once it was used for an answer. They can share it again.",
};
