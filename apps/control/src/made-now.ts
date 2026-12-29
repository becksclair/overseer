import type { VoiceLocale } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import { recipients } from "./plugin-approvals.ts";
import { controlPrompts } from "./prompts/index.ts";
import { shownApp, type AppNames, type MadeNow } from "./requests.ts";
import { draftLeft } from "./worker-results.ts";

const quoted = (text: string) => text.replace(/^/gm, "> ");

/** Says to the owner how something stands now that a request has left. `isWhole`: a draft with its text. */
export function asItIsNow(
  made: MadeNow,
  {
    ledger,
    locale,
    zone,
    appName,
  }: {
    ledger: Pick<Ledger, "reminders">;
    locale: VoiceLocale | undefined;
    zone: string;
    appName?: AppNames | undefined;
  },
  isWhole: boolean,
): string {
  const { leftBehind, savedForOwner } = controlPrompts(locale);
  switch (made.kind) {
    case "draft": {
      const { message, plugin, stands } = made;
      const app = shownApp(plugin, appName);
      const line = stands
        ? draftLeft({ state: "saved", message, app }, locale)
        : leftBehind({ kind: "draft", app, to: (message && recipients(message)) ?? "" });
      // Its app has the text as well.
      return message?.text && isWhole ? `${line}\n\n${quoted(message.text)}` : line;
    }
    case "rule":
      return made.text === undefined
        ? leftBehind({ kind: "rule" })
        : savedForOwner({ kind: "rule", did: "saved", id: made.id, text: made.text });
    case "reminder": {
      const { reminders } = ledger;
      const reminder = [...reminders.scheduled(), ...reminders.paused()].find(
        ({ id }) => id === made.id,
      );
      if (reminder) return savedForOwner({ kind: "reminder", did: "saved", reminder });
      const { title, wentOffAt } = made;
      const wentOff = wentOffAt === undefined ? undefined : { at: wentOffAt, timezone: zone };
      return leftBehind({ kind: "reminder", title, wentOff });
    }
  }
}
