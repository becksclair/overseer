import {
  type ActionApproval,
  type DraftCard as Draft,
  type OutgoingChat,
  type OutgoingEmail,
  type ReminderPause,
  SUPPORTED_VOICE_LOCALES,
  type VoiceLocale,
} from "@overseer/protocol";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { ActionApprovalCard } from "./action-approval-card.tsx";
import { CARD_TEXTS, cardTexts } from "./card-texts.ts";
import { elementTree, mountComponent } from "./component-fixture.ts";
import { DraftCard } from "./draft-card.tsx";
import { PromptApprovalCard, QuestionCard } from "./prompt-cards.tsx";
import { ReminderCreateCard } from "./reminder-create-card.tsx";
import { ReminderMoveCard } from "./reminder-move-card.tsx";
import { ReminderPauseCard } from "./reminder-pause-card.tsx";
import { AudioPlayer } from "./whatsapp-audio.tsx";

const NOW = 1_900_000_000_000;
beforeAll(() => void setSystemTime(NOW));
afterAll(() => void setSystemTime());

const nothing = async () => {};
const waits = { state: "pending", taskId: "x1", expiresAt: NOW + 60_000 } as const;
const person = [{ email: "x2@test" }];
const quoted = { sender: "X3", text: "X4" };
const picture = { name: "X5", size: 1_234_000, preview: "image" } as const;
const sound = { name: "X6", size: 2_345_000, preview: "audio" } as const;
const video = { name: "X7", size: 5_678_000, preview: "video" } as const;

type Language = { language: VoiceLocale };
function action(args: object, more: object = {}) {
  const approval = {
    ...waits,
    approvalId: "daemon:plugin:x8",
    tool: "plugin_mcp_call",
    reason: "X9",
    args: {
      plugin: "x10",
      server: "x11",
      mcpTool: "x12",
      summary: "X13",
      destructive: false,
      ...args,
    },
    ...more,
  } as ActionApproval;
  const files = { load: () => new Promise<never>(() => {}) };
  return ({ language }: Language) => (
    <ActionApprovalCard approval={approval} respond={nothing} files={files} language={language} />
  );
}
const email = (message: Partial<OutgoingEmail>) =>
  action({ message: { to: person, cc: person, bcc: person, from: person, ...message } });
const chat = (message: Partial<OutgoingChat>) =>
  action({
    message: {
      kind: "chat",
      service: "X14",
      recipient: { kind: "person", name: "X15" },
      text: "X16",
      attachments: [],
      ...message,
    },
  });

const pendingDraft = {
  ...waits,
  draftId: "daemon:draft:x17",
  revision: 1,
  revisionHash: "a".repeat(64),
  recipient: { name: "X18", address: "X19" },
  channel: "X20",
  subject: "X21",
  body: "X22",
} satisfies Draft;
const draft =
  (state: object, props: object = {}) =>
  ({ language }: Language) => (
    <DraftCard
      draft={{ ...pendingDraft, ...state } as Draft}
      actions={{ respond: nothing, edit: nothing }}
      language={language}
      {...props}
    />
  );

const reminder = {
  ...waits,
  approvalId: "daemon:reminder:x23",
  reminderId: "x24",
  title: "X25",
  timezone: "Europe/Madrid",
  createdAt: "2030-01-01T10:30:00.000Z",
};
const pause = (more: Partial<Extract<ReminderPause, { state: "pending" }>>) => {
  const shown = {
    ...reminder,
    kind: "once",
    nextDueAt: "2030-01-11T08:00:00.000Z",
    sameTitleCount: 0,
    ...more,
  } as ReminderPause;
  return ({ language }: Language) => (
    <ReminderPauseCard pause={shown} respond={nothing} language={language} />
  );
};
const option = { label: "X26", description: "X27" };

/** Every kind of card with all that it can hold. */
const CARDS: Record<string, (props: Language) => React.ReactNode> = {
  plugin: action({}),
  "destructive plugin": action({ destructive: true }),
  purchase: action({ plugin: "Overseer", server: "overseer", mcpTool: "ask_to_buy" }),
  expired: action({}, { expiresAt: 1 }),
  email: email({
    subject: "",
    text: "",
    plainText: "X28",
    replyTo: person,
    attachments: [],
    mayAlreadyBeSent: true,
    hiddenCharacters: true,
  }),
  chat: chat({
    attachments: [picture, sound, video],
    replyTo: quoted,
    disappearsAfterSeconds: 604_800,
    mayAlreadyBeSent: true,
    hiddenCharacters: true,
  }),
  reaction: chat({ recipient: { kind: "group", name: "X29" }, reactionTo: quoted }),
  sound: ({ language }) => (
    <AudioPlayer label="X30" onLoad={() => new Promise(() => {})} language={language} />
  ),
  draft: draft({}),
  "sent draft": draft({ state: "resolved", outcome: "sent" }),
  "new reminder": ({ language }) => (
    <ReminderCreateCard
      create={{ ...reminder, dueAt: "2030-01-11T08:00:00.000Z" }}
      respond={nothing}
      language={language}
    />
  ),
  "moved reminder": ({ language }) => (
    <ReminderMoveCard
      move={{
        ...reminder,
        fromDueAt: "2030-01-11T08:00:00.000Z",
        toDueAt: "2030-01-12T08:00:00.000Z",
        sameTitleCount: 1,
      }}
      respond={nothing}
      language={language}
    />
  ),
  "paused reminder": pause({}),
  "paused repeating reminder": pause({ kind: "recurring", cron: "x31", sameTitleCount: 2 }),
  approval: ({ language }) => (
    <PromptApprovalCard
      approval={{ approvalId: "x32", prompt: "X33" }}
      respond={nothing}
      language={language}
    />
  ),
  question: ({ language }) => (
    <QuestionCard
      question={{
        questionId: "x34",
        prompt: "X35",
        questions: [
          { header: "X36", question: "X37", options: [option], multiple: true, atLeast: 2 },
          { header: "X38", question: "X39", options: [] },
        ],
      }}
      answer={nothing}
      language={language}
    />
  ),
};

/** Everything fixed that a reader of the card sees or hears, without what the card is about. */
function wordsIn(html: string) {
  const words = [...html.matchAll(/>([^<]+)<|(?:aria-label|placeholder|alt)="([^"]+)"/gu)].map(
    ([, text, label]) =>
      (text ?? label)!
        .replace("&#x27;", "'")
        .replace(/[Xx]\d+(?:@test)?|Europe\/Madrid|&[lg]t;/gu, "")
        .trim(),
  );
  return words.filter((text) => /\p{L}/u.test(text));
}
function shownBy(card: (props: Language) => React.ReactNode, language: VoiceLocale) {
  return wordsIn(mountComponent(card, { language }, { nested: true }).markup());
}
/** A draft while it is changed, and after it changed elsewhere meanwhile. */
function editing(language: VoiceLocale) {
  const { edit } = cardTexts(language).draft;
  const shown: Parameters<typeof DraftCard>[0] = {
    draft: pendingDraft,
    actions: { respond: nothing, edit: nothing },
    language,
  };
  const card = mountComponent(DraftCard, shown);
  const find = (is: (element: React.ReactElement<Record<string, unknown>>) => boolean) =>
    [...elementTree(card.tree())].findLast(is)!;
  card.fire(
    find(({ props }) => props.children === edit),
    "onClick",
  );
  card.fire(
    find(({ type }) => type === "textarea"),
    "onChange",
    { target: { value: "X40" } },
  );
  const first = card.markup();
  card.setProps({ draft: { ...pendingDraft, revisionHash: "b".repeat(64) } });
  const changed = card.markup();
  card.setProps({ decided: "X41" });
  return wordsIn(first + changed + card.markup());
}
/** Every text of a catalog, also those that no card above shows. */
function textsIn(part: unknown): string[] {
  if (typeof part === "function") return textsIn(part(2));
  return typeof part === "string" ? [part] : Object.values(part as object).flatMap(textsIn);
}

test.each([
  ["es-ES", ["ID", "No", "Normal", "Plugin", "WhatsApp"]],
  ["it-IT", ["Cc", "ID", "No", "Plugin", "Server", "WhatsApp"]],
] as const)("nothing fixed on any card is left in English in %s", (language, same) => {
  const kept = new Set<string>();
  function compare(words: (language: VoiceLocale) => string[]) {
    const english = words("en");
    const here = words(language);
    expect(here).toHaveLength(english.length);
    expect(english).not.toBeEmpty();
    for (const text of here) if (english.includes(text)) kept.add(text);
  }
  compare((of) => textsIn(CARD_TEXTS[of]));
  for (const card of Object.values(CARDS)) compare((of) => shownBy(card, of));
  compare(editing);
  expect([...kept].toSorted()).toEqual([...same]);
});

// The other cards are clicked where they are answered for other devices, and this one is not there.
test.each(SUPPORTED_VOICE_LOCALES)("the buttons of a pause in %s do what they say", (language) => {
  const { title, buttons } = cardTexts(language).pauseReminder;
  expect(title).toStartWith(buttons.approve);
  for (const decided of ["deny", "approve"] as const) {
    const sent: string[] = [];
    const card = mountComponent(ReminderPauseCard, {
      pause: {
        ...reminder,
        kind: "once",
        nextDueAt: "2030-01-11T08:00:00.000Z",
        sameTitleCount: 0,
      },
      respond: async (_: unknown, decision: string) => void sent.push(decision),
      language,
    } as Parameters<typeof ReminderPauseCard>[0]);
    const button = [...elementTree(card.tree())].find(
      ({ props }) => props.children === buttons[decided],
    );
    card.fire(button!, "onClick");
    expect(sent).toEqual([decided]);
  }
});
