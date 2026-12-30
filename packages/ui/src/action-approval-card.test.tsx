import type { ActionApproval, OutgoingChat, OutgoingEmail, VoiceLocale } from "@overseer/protocol";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionApprovalCard } from "./action-approval-card.tsx";

const NOW = 1_900_000_000_000;
const RULE_ID = "00000000-0000-4000-8000-000000000003";

const watchPending: Extract<ActionApproval, { state: "pending"; tool: "remove_watch_rule" }> = {
  state: "pending",
  approvalId: "daemon:watch:00000000-0000-4000-8000-000000000004",
  taskId: "task-watch",
  tool: "remove_watch_rule",
  args: { ruleId: RULE_ID },
  ruleName: "Synthetic alert",
  reason: "Stop this rule from matching future events.",
  expiresAt: NOW + 60_000,
};

// The card reads the clock to tell whether it has expired, so the clock is the one the cards are for.
beforeAll(() => void setSystemTime(NOW));
afterAll(() => void setSystemTime());

const render = (approval: ActionApproval) =>
  renderToStaticMarkup(<ActionApprovalCard approval={approval} respond={async () => {}} />);

test("preserves existing watch approval pending and resolved rendering", () => {
  const pendingHtml = render(watchPending);
  expect(pendingHtml).toContain("Remove watch rule");
  expect(pendingHtml).toContain("Synthetic alert");
  expect(pendingHtml).toContain(`<code>${RULE_ID}</code>`);
  expect(pendingHtml).toContain("<code>remove_watch_rule</code>");
  expect(pendingHtml).toContain("Stop this rule from matching future events.");
  expect(pendingHtml).toContain(">Deny</button>");
  expect(pendingHtml).toContain(">Allow once</button>");
  expect(pendingHtml).not.toContain("configured connectors");

  for (const [outcome, copy] of [
    ["removed", "Watch rule removed."],
    ["absent", "Watch rule was already absent."],
    ["denied", "Removal declined."],
    ["failed", "Watch rule could not be removed."],
    ["indeterminate", "Removal outcome unknown. Check the watch rules before trying again."],
  ] as const) {
    const resolvedHtml = render({
      state: "resolved",
      approvalId: watchPending.approvalId,
      tool: "remove_watch_rule",
      args: { ruleId: RULE_ID },
      outcome,
    });
    expect(resolvedHtml).toContain(copy);
    expect(resolvedHtml).not.toContain("<button");
  }
});

test("never offers a decision on an expired card", () => {
  const html = render({ ...watchPending, expiresAt: 1 });
  expect(html).toContain("Approval expired.");
  expect(html).not.toContain(">Allow once</button>");
  expect(html).not.toContain(">Deny</button>");
});

test("renders plugin_mcp_call approvals for destructive plugin writes", () => {
  const html = render({
    state: "pending",
    taskId: "task-plugin-1",
    approvalId: "daemon:plugin:11111111-1111-4111-8111-111111111111",
    expiresAt: Date.now() + 60_000,
    tool: "plugin_mcp_call",
    args: {
      plugin: "tidal-connector",
      server: "tidal",
      mcpTool: "delete_playlist",
      summary: 'Goal:\n  Two lines\n\nAlso: {"id":"pl-9"}',
      destructive: true,
    },
    reason: 'Plugin "tidal-connector" wants to run destructive action "delete_playlist".',
  });
  expect(html).toContain("Confirm destructive plugin action");
  expect(html).toContain("<code>tidal-connector</code>");
  expect(html).toContain("<code>delete_playlist</code>");
  expect(html).toContain(
    "<p>Goal:</p><p>  Two lines</p><p></p><p>Also: {&quot;id&quot;:&quot;pl-9&quot;}</p>",
  );
  expect(html).toContain(">Deny</button>");
  expect(html).toContain(">Allow once</button>");
});

const ownApproval = (mcpTool: string): ActionApproval => ({
  state: "pending",
  taskId: "task-own",
  approvalId: "daemon:plugin:44444444-4444-4444-8444-444444444444",
  expiresAt: Date.now() + 60_000,
  tool: "plugin_mcp_call",
  args: {
    plugin: "Overseer",
    server: "overseer",
    mcpTool,
    summary: "Shop: Paper & Twine\nItems:\n  2 × Blue notebook, A5\nTotal: EUR 23.40",
    destructive: false,
  },
  reason: "An order is about to be placed: EUR 23.40 at Paper & Twine.",
});

test("asks about a purchase in plain words, with buttons that say what they do", () => {
  const html = render(ownApproval("ask_to_buy"));
  expect(html).toContain(">Buy this?</h2>");
  expect(html).toContain("2 × Blue notebook, A5");
  expect(html).toContain("EUR 23.40");
  // With the buttons, which stay on the screen while the text above them scrolls.
  const [, decision] = html.split('class="action-approval-card__decision"');
  expect(decision).toContain("An order is about to be placed");
  expect(decision).toContain(">Buy</button>");
  expect(html).toContain(">Buy</button>");
  expect(html).toContain(">Don&#x27;t buy</button>");
  for (const technical of ["ask_to_buy", "plugin", "MCP", "Allow once"])
    expect(html).not.toContain(technical);
});

test.each([
  ["place_outbound_phone_errand", "Make this phone call?"],
  ["something_new", "Allow this?"],
])("names no tool on Overseer's own card for %s", (tool, title) => {
  const html = render(ownApproval(tool));
  expect(html).toContain(`>${title}</h2>`);
  expect(html).not.toContain(tool);
  expect(html).toContain(">Allow once</button>");
});

const emailApproval = (message: Partial<OutgoingEmail> = {}): ActionApproval => ({
  state: "pending",
  taskId: "task-plugin-2",
  approvalId: "daemon:plugin:22222222-2222-4222-8222-222222222222",
  expiresAt: Date.now() + 60_000,
  tool: "plugin_mcp_call",
  args: {
    plugin: "fastmail-mcp",
    server: "fastmail",
    mcpTool: "send_draft",
    summary: '{"draftId":"D-1"}',
    destructive: true,
    message: {
      from: [{ name: "Robin", email: "robin@example.com" }],
      replyTo: [],
      to: [{ name: "Mara", email: "mara@example.com" }, { email: "theo@example.com" }],
      cc: [{ email: "cc@example.com" }],
      bcc: [{ email: "quiet@example.com" }],
      subject: "Thursday",
      text: "Hi Mara,\n\n<b>Thursday</b> works.",
      attachments: [{ name: "plan.pdf", size: 1_234_000 }],
      hiddenCharacters: false,
      mayAlreadyBeSent: false,
      ...message,
    },
  },
  reason: "Synthetic",
});

test("shows an email exactly as it will be sent", () => {
  const html = render(emailApproval({ text: `Start${"\nline".repeat(5_000)}\nEnd` }));
  for (const part of [
    "Send this email?",
    "Robin",
    "&lt;mara@example.com&gt;",
    "theo@example.com",
    "cc@example.com",
    "quiet@example.com",
    "Thursday",
    "plan.pdf",
    "1.2 MB",
    "\nEnd",
    ">Send</button>",
    "t send</button>",
  ])
    expect(html).toContain(part);
  expect(html).not.toContain("send_draft");
  expect(html).not.toContain("Replies go to");
  expect(render(emailApproval())).toContain("&lt;b&gt;Thursday&lt;/b&gt; works.");
});

test("points out what an email's text alone would not show", () => {
  const html = render(
    emailApproval({
      plainText: "Friday works.",
      hiddenCharacters: true,
      mayAlreadyBeSent: true,
      replyTo: [{ email: "elsewhere@example.com" }],
    }),
  );
  expect(html).toContain("Friday works.");
  expect(html).toContain("invisible characters");
  expect(html).toContain("could arrive twice");
  expect(html).toContain("elsewhere@example.com");
});

const chatApproval = (message: Partial<OutgoingChat> = {}): ActionApproval => ({
  state: "pending",
  taskId: "task-plugin-3",
  approvalId: "daemon:plugin:33333333-3333-4333-8333-333333333333",
  expiresAt: Date.now() + 60_000,
  tool: "plugin_mcp_call",
  args: {
    plugin: "whatsapp-connector",
    server: "whatsapp",
    mcpTool: "confirm_draft",
    summary: '{"decision":"send"}',
    destructive: true,
    message: {
      kind: "chat",
      service: "WhatsApp",
      recipient: { kind: "person", name: "Mara", number: "+1 202 555 0123" },
      text: "<b>Thursday</b> works.",
      attachments: [{ name: "plan.pdf", size: 1_234_000 }],
      hiddenCharacters: false,
      ...message,
    },
  },
  reason: "Synthetic",
});

test("shows a chat message as a message, not as an email", () => {
  const html = render(chatApproval({ text: `Start${"\nline".repeat(5_000)}\n<b>End</b>` }));
  for (const part of [
    "Send this WhatsApp message?",
    "Mara",
    "+1 202 555 0123",
    "plan.pdf",
    "1.2 MB",
    "\n&lt;b&gt;End&lt;/b&gt;",
    ">Send</button>",
    "t send</button>",
  ])
    expect(html).toContain(part);
  for (const part of ["email", "Subject", "confirm_draft", "Disappears"])
    expect(html).not.toContain(part);
});

test("says that a chat message may have been sent before", () => {
  expect(render(chatApproval())).not.toContain("could arrive twice");
  expect(render(chatApproval({ mayAlreadyBeSent: true }))).toContain(
    "An earlier try to send this may have worked. Check the chat first, or it could arrive twice.",
  );
});

test("shows what a chat reply or reaction is about and who gets it", () => {
  const quoted = { sender: "Theo", text: "Which day?" };
  const group = { kind: "group", name: "Book club" } as const;
  const reply = render(
    chatApproval({
      recipient: group,
      replyTo: quoted,
      attachments: [],
      disappearsAfterSeconds: 604_800,
      hiddenCharacters: true,
    }),
  );
  for (const part of ["Group", "Book club", "Reply to", "Theo", "Which day?", "after 7 days"])
    expect(reply).toContain(part);
  expect(reply).toContain("This message contains invisible characters");
  expect(reply).not.toContain("Attached");

  const reaction = render(chatApproval({ recipient: group, reactionTo: quoted, text: "👍" }));
  expect(reaction).toContain("Send this WhatsApp reaction?");
  expect(reaction).toContain("Reacts to");
  expect(reaction).toContain("👍");
});

test("an attached picture, recording or video can be looked at or played on the card", () => {
  const approval = chatApproval({
    attachments: [
      { name: "PNG image", size: 9, preview: "image" },
      { name: "Voice message", size: 9, preview: "audio" },
      { name: "clip.mp4", size: 9, preview: "video" },
      { name: "plan.pdf", size: 9 },
    ],
  });
  const html = renderToStaticMarkup(
    <ActionApprovalCard
      approval={approval}
      respond={async () => {}}
      files={{ load: () => new Promise(() => {}) }}
    />,
  );
  expect(html.match(/action-approval-card__picture/gu)).toHaveLength(1);
  expect(html).toContain('aria-label="Play Voice message"');
  expect(html).toContain('aria-label="Play clip.mp4"');
  expect(html.match(/ui-voice-play"/gu)).toHaveLength(1);
});

test("the owner sees what Send remembers and why a repeated message needs attention", () => {
  const text = "Message start" + " and more".repeat(900);
  for (const approval of [chatApproval({ text }), emailApproval({ text })]) {
    const reason = "Sending saves this address for Mum. This request has already tried to send it.";
    const html = render({ ...approval, reason } as ActionApproval);
    expect(html).toContain(reason);
    expect(html.indexOf(reason)).toBeLessThan(html.indexOf("Message start"));
  }
});

/** Everything that a reader of the card sees or hears, but for what the card is about. */
function fixedWords(approval: ActionApproval, language: VoiceLocale): Set<string> {
  const html = renderToStaticMarkup(
    <ActionApprovalCard
      approval={{ ...approval, language } as ActionApproval}
      respond={async () => {}}
      files={{ load: () => new Promise(() => {}) }}
    />,
  );
  const words = [...html.matchAll(/>([^<]+)<|aria-label="([^"]+)"/gu)].map(([, text, label]) =>
    (text ?? label)!
      .replaceAll("&amp;", "&")
      .replace(/^&lt;(.*)&gt;$/u, "$1")
      .trim(),
  );
  const given = JSON.stringify(approval);
  return new Set(words.filter((text) => /\p{L}/u.test(text) && !given.includes(text)));
}

test.each([
  ["es-ES", ["Plugin"]],
  ["it-IT", ["Plugin", "Server", "Cc"]],
] as const)("nothing fixed on a card is left in English in %s", (language, same) => {
  const person = [{ email: "x1@example.test" }];
  const quoted = { sender: "X2", text: "X3" };
  const files = [
    { name: "X4", size: 1_234_000, preview: "image" },
    { name: "X5", size: 5_678_000, preview: "video" },
  ] as const;
  const plugin = (destructive: boolean) =>
    ({
      ...ownApproval("x6"),
      args: { plugin: "x7", server: "x8", mcpTool: "x6", summary: "X9", destructive },
    }) as ActionApproval;
  const cards = [
    plugin(false),
    plugin(true),
    ownApproval("ask_to_buy"),
    emailApproval({
      subject: "",
      text: "",
      plainText: "X10",
      replyTo: person,
      mayAlreadyBeSent: true,
      hiddenCharacters: true,
    }),
    chatApproval({
      text: "X13",
      attachments: [...files],
      replyTo: quoted,
      disappearsAfterSeconds: 604_800,
      mayAlreadyBeSent: true,
      hiddenCharacters: true,
    }),
    chatApproval({ recipient: { kind: "group", name: "X11" }, reactionTo: quoted, text: "X12" }),
    { ...ownApproval("ask_to_buy"), expiresAt: 1 } as ActionApproval,
  ];
  const kept = new Set<string>();
  for (const card of cards) {
    const english = fixedWords(card, "en");
    const here = fixedWords(card, language);
    expect(english.size).toBeGreaterThan(2);
    for (const words of here) if (english.has(words)) kept.add(words);
  }
  expect([...kept].toSorted()).toEqual([...same].toSorted());
});
