import {
  PHONE_LINE_MAX_ANSWER_RING_DELAY,
  PHONE_LINE_MIN_ANSWER_RING_DELAY,
  PHONE_LINE_PASSPHRASE_MAX_LENGTH,
  PHONE_LINE_PASSPHRASE_MIN_LENGTH,
  phoneLineSettingsSchema,
  type PhoneLineSettings,
} from "@overseer/protocol";

type Issue = { path: PropertyKey[]; code: string; message: string };

const PASSPHRASE = "ownerPassphrase";
const FIELD_PROBLEMS: Record<string, string> = {
  martaSurname: "Enter Marta's surname, up to 64 characters.",
  kateSurname: "Enter Kate's surname, up to 64 characters.",
  paCalendarName: "Enter a calendar name, up to 120 characters.",
  answerRingDelay: `Choose a ring delay from ${PHONE_LINE_MIN_ANSWER_RING_DELAY} to ${PHONE_LINE_MAX_ANSWER_RING_DELAY}.`,
  [PASSPHRASE]: `Use at least ${PHONE_LINE_PASSPHRASE_MIN_LENGTH} letters or numbers in the passphrase, up to ${PHONE_LINE_PASSPHRASE_MAX_LENGTH} characters.`,
};

/** A sentence for a draft that failed validation. A schema error's own message is a JSON dump. */
export function phoneLineDraftProblem(error: unknown): string {
  const fallback = "Check the phone line settings and try again.";
  if (!(error instanceof Error)) return fallback;
  if (!("issues" in error)) return error.message;
  const problems = (error.issues as Issue[]).map(({ path, code, message }) => {
    if (code === "unrecognized_keys") return;
    // The passphrase is checked on its own, so its issues carry no field name.
    if (!path.length) return FIELD_PROBLEMS[PASSPHRASE];
    return code === "custom" ? `${message}.` : FIELD_PROBLEMS[String(path[0])];
  });
  return [...new Set(problems.filter(Boolean))].join(" ") || fallback;
}

export function readPhoneLineSettings(body: unknown): PhoneLineSettings {
  const result = phoneLineSettingsSchema.safeParse(body);
  if (result.success) return result.data;
  throw new Error("The service sent phone line settings this version cannot read.");
}
