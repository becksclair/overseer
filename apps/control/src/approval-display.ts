import { environmentSecrets, sanitize, TOO_DEEP } from "./diagnostic-sanitize.ts";

/** Characters an approval card cannot show, or that could make its text read as something else. */
export const HIDDEN_CONTROL_CHARS =
  /(?![\t\r\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034F\u115F\u1160\u3164\uFFA0]/gu;
export const LINE_BREAK_CHARS = /[\t\r\n\p{Zl}\p{Zp}]+/gu;

/**
 * A call as its card shows it, and what it does not show, by the names of the arguments. Nothing if
 * some of it would be missing without a word. `isOwnTool` leaves out credentials alone. The files
 * that a plugin uploads would fill a card and tell a reader nothing, so there they are only counted.
 */
export function forCard(call: Record<string, unknown>, isOwnTool = false) {
  const hidden = new Map<string, string>();
  const shown = sanitize(call, environmentSecrets(process.env), {
    keepsData: isOwnTool,
    onHidden: (path, isWhole) =>
      hidden.set(
        path,
        isWhole
          ? "hidden, because its name looks like that of a password or sign-in code"
          : "partly hidden, because that part looks like a password or sign-in code",
      ),
  });
  if ("truncated" in shown && !("truncated" in call)) return;
  if (JSON.stringify(shown).includes(TOO_DEEP)) return;
  return { shown, hidden: [...hidden].map(([label, value]) => ({ label, value })) };
}
