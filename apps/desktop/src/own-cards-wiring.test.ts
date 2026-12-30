/**
 * The apps cannot be run here, so this holds the lines that join what waits in the conversation to
 * the inbox above it. The parts themselves are tested in packages/ui.
 */
import { expect, test } from "bun:test";

/** The formatter decides where a line ends, and only one app has its inbox from the start. */
const plain = (code: string) =>
  code.replace(/\s+/g, "").replaceAll(",)", ")").replaceAll("phoneInbox?.", "phoneInbox.");

test.each([
  ["desktop", "./desktop-app.ts", "renderQuestion();"],
  ["Android", "../../android/src/main.ts", "notePrompt();"],
])("the inbox of the %s app hears of all that waits behind it", async (platform, path, notes) => {
  const source = await Bun.file(new URL(path, import.meta.url)).text();
  for (const line of [
    platform === "Android"
      ? "createOwnCards(() => { syncControlWork(); phoneInbox.questionsChanged(); attention.check(); });"
      : "createOwnCards(() => { phoneInbox.questionsChanged(); attention.check(); });",
    "const waitingCards = () => [...ownCards.waiting(), ...ownerCards.shown().cards];",
    "waitingCards, showCard: showWaitingCard, onUntold: showError,",
    "onDecidedElsewhere: ownCards.remove,",
    "key: `own ${cardId} ${ownPrompt.opening()}`,",
    "ownPrompt.show(pendingQuestion?.",
  ])
    expect(plain(source)).toContain(plain(line));

  // The cards cannot be mounted without the list. The question or approval of a job has no mount,
  // so whoever changes it has to say so.
  const changes = source
    .split(/\n(?=(?:async )?function )/)
    .filter((body) => /^\s+pending(Question|Approval) =\s/m.test(body));
  expect(changes).toHaveLength(2);
  for (const body of changes) expect(body.slice(body.lastIndexOf("pending"))).toContain(notes);
});
