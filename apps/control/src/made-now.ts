import type { VoiceLocale } from "@overseer/protocol";
import type { UnansweredCard, WorkerCard } from "./brain-subagent-store.ts";
import type { Ledger } from "./ledger.ts";
import { recipients } from "./plugin-approvals.ts";
import { controlPrompts } from "./prompts/index.ts";
import { type HelperCard, isOpenRequest, type RequestState } from "./request-work.ts";
import { shownApp, type AppNames, type MadeNow } from "./requests.ts";
import { cardOutcome, draftLeft, messageSent } from "./worker-results.ts";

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
      const { message, plugin, stands, wasSent } = made;
      const app = shownApp(plugin, appName);
      const to = message && recipients(message);
      const line = stands
        ? draftLeft({ state: "saved", message, app }, locale)
        : wasSent
          ? messageSent(to, locale)
          : leftBehind({ kind: "draft", app, to: to ?? "" });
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

/** Without those that more can come of, while the request goes on. */
export const settledCards = (cards: readonly HelperCard[], state: RequestState | undefined) =>
  cards.filter(({ isOpen }) => !isOpen || (state !== undefined && !isOpenRequest(state)));

/** Says to the owner what came of a card, with its app by the name that people know. */
export const cameOfCard = (
  card: WorkerCard | UnansweredCard,
  { locale, appName }: { locale: VoiceLocale | undefined; appName?: AppNames | undefined },
) => cardOutcome({ ...card, plugin: shownApp(card.plugin, appName) }, locale);
