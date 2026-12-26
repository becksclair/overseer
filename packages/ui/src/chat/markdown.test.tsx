import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SceneContent, scenePollDelay } from "./apparition-scene.tsx";
import { elementTree, mountComponent, type RenderedElement } from "../component-fixture.ts";
import { ChatMarkdown } from "./markdown.tsx";
import { groupRows, type ChatAsset, type ChatTimelineRow } from "./model.ts";

function render(text: string, assets: ChatAsset[] = []) {
  return renderToStaticMarkup(
    <ChatMarkdown row={{ role: "assistant", text, assets }} options={{}} />,
  );
}

test("renders Markdown tables, code, and inline and block math", () => {
  const html = render(
    [
      "|Result|Value|",
      "|---|---|",
      "|One|$2^2$|",
      "",
      "```ts",
      "const x = 4;",
      "```",
      "",
      "```math",
      "\\frac{1}{2}",
      "```",
    ].join("\n"),
  );
  expect(html).toContain("<table>");
  expect(html).toContain("<msup>");
  expect(html).toContain("<mfrac>");
  expect(html).toContain("hljs-keyword");
  expect(html).toContain('aria-label="Copy code"');
});

test("reference-style inline media is displayed once and quoted code never consumes an attachment", () => {
  const assets: ChatAsset[] = [
    { id: "sent", title: "Generated PNG", kind: "image" },
    { id: "standalone", title: "Voice note", kind: "audio" },
  ];
  const html = render(
    "![scene][pic]\n\n[pic]: overseer-asset:sent\n\n`[clip](overseer-asset:standalone)`",
    assets,
  );
  expect(html.match(/Generated PNG/g)).toHaveLength(1);
  expect(html.match(/chat-media--audio/g)).toHaveLength(1);
  expect(html).toContain("<code>[clip](overseer-asset:standalone)</code>");
});

test("file attachments offer the native save action when the host supplies it", () => {
  const html = renderToStaticMarkup(
    <ChatMarkdown
      row={{
        role: "user",
        text: "",
        assets: [{ id: "doc", title: "report.txt", kind: "file" }],
      }}
      options={{ downloadAsset: () => {} }}
    />,
  );
  expect(html).toContain('<button type="button" class="chat-file">');
  expect(html).toContain("report.txt");
  expect(html).not.toContain("<a ");
});

test("renders a valid editable-table fence as an interactive card and keeps invalid fences as code", () => {
  const html = render(
    ["```editable-table", "| Task | Done |", "| --- | --- |", "| Draft | no |", "```"].join("\n"),
  );
  expect(html).toContain('class="editable-table-card"');
  expect(html).toContain('aria-label="Row 1, Column 1"');
  expect(html).toContain(">Submit to Kate</button>");

  // A call's transcript shows the same table without a way to edit or send it.
  const readOnly = renderToStaticMarkup(
    <ChatMarkdown
      row={{ role: "assistant", text: "```editable-table\n| Task |\n| --- |\n| Draft |\n```" }}
      options={{ readOnly: true }}
    />,
  );
  expect(readOnly).toContain("<td>Draft</td>");
  expect(readOnly).not.toMatch(/<input|Submit/);

  const invalid = render("```editable-table\nnot a table\n```");
  expect(invalid).not.toContain("editable-table-card");
  expect(invalid).toContain("Copy code");
  expect(invalid).toContain("not a table");
});

test("ignores executable markdown and keeps fenced HTML as code", () => {
  const html = render(
    "<script>boom()</script>\n\n[link](javascript:boom)\n\n```html\n<button>text</button>\n```",
  );
  expect(html).not.toContain("<script>");
  expect(html).not.toContain('href="javascript:');
  expect(html).not.toContain("<iframe");
  expect(html).toContain("Copy code");
});

test("activity folds preserve chronology, answers and published visuals", () => {
  const groups = groupRows([
    { id: "1", role: "activity", text: "Working", taskId: "a" },
    { id: "2", role: "activity", text: "Rendering", taskId: "a" },
    {
      id: "3",
      role: "activity",
      text: "",
      taskId: "a",
      assets: [{ id: "chart", kind: "html", title: "Chart" }],
    },
    { id: "4", role: "assistant", text: "Ready", taskId: "a" },
    { id: "5", role: "activity", text: "Completed", taskId: "a" },
    { id: "6", role: "activity", text: "Working", taskId: "b" },
  ]);
  expect(groups.map((item) => item.kind)).toEqual(["work", "row", "row", "work", "work"]);
});

const child = (id: string, taskId: string) => ({
  role: "activity" as const,
  id,
  taskId,
  text: id,
  subagent: { id, title: id, status: "running" as const },
});

test("groups children by parent task across intervening messages", () => {
  const groups = groupRows([
    child("reviewer", "first"),
    { id: "message", text: "Update", role: "assistant" },
    child("other", "second"),
    child("researcher", "first"),
  ]);
  expect(
    groups.map((group) => (group.kind === "row" ? group.row.id : group.rows.map((row) => row.id))),
  ).toEqual([["reviewer", "researcher"], "message", ["other"]]);
});

test("GitHub autolinks collapse to PR and issue numbers while keeping the original destination", () => {
  const pr = "https://github.com/acme/repo/pull/15/files?diff=split#file-7";
  const issue = "https://github.com/acme/repo/issues/123#café";
  const html = render(
    `${pr} and <${issue}>. [the fix](${pr}) www.github.com/acme/repo/pull/9#café`,
  );
  expect(html).toContain(`href="${pr}"`);
  expect(html).toContain(`href="${encodeURI(issue)}"`);
  expect(html.match(/>PR #15</g)).toHaveLength(1);
  expect(html).toContain(">Issue #123<");
  expect(html).toContain(">the fix<");
  expect(html).toContain(">PR #9<");
  expect(html).toContain('href="http://www.github.com/acme/repo/pull/9#caf%C3%A9"');
  expect(html.match(/class="chat-github-link"/g)).toHaveLength(4);
  expect(html).not.toContain("interestfor");
});

test("preserves media links, formatted labels, code and mailto while decorating web links", () => {
  const url = "https://github.com/acme/repo/issues/123";
  const html = render(
    `[repo](https://github.com/acme/repo) [docs](https://example.org) [**details**](${url}) [![image](https://example.org/a.png)](${url}) [mail](mailto:me@example.org) \`${url}\``,
  );
  expect(html.match(/class="chat-link-icon"/g)).toHaveLength(2);
  expect(html).toContain("lucide-external-link");
  expect(html).toContain('title="https://example.org"');
  expect(html).toContain("<strong>details</strong>");
  expect(html).toContain("chat-media--image");
  expect(html).toContain(">mail</a>");
  expect(html).toContain(`<code>${url}</code>`);
});

test("keeps HTTP media links navigable and embeds HTTPS media", () => {
  const html = render("[photo](http://example.org/image.png) [clip](https://example.org/clip.mp4)");
  expect(html).toContain('href="http://example.org/image.png"');
  expect(html).not.toContain("chat-media--image");
  expect(html).toContain("chat-media--video");
});

test("preview-capable links request metadata only on interaction and never mark a lookalike host", () => {
  const item = "https://github.com/acme/repo/pull/15";
  const text = `[**the *fix***](${item}) [![image](https://example.org/a.png)](${item}) https://github.com.invalid/acme/repo/pull/15 https://github.com/acme/repo/pull/123oops`;
  const html = renderToStaticMarkup(
    <ChatMarkdown
      row={{ role: "user", text }}
      options={{
        githubPreview: () => {
          throw new Error("eager lookup");
        },
      }}
    />,
  );
  expect(html).toContain("<strong>the <em>fix</em></strong></a>");
  expect(html.match(/interestfor="/g)).toHaveLength(1);
  expect(html.match(/popover="hint"/g)).toHaveLength(1);
  expect(html).toContain(`href="https://github.com.invalid/acme/repo/pull/15"`);
  expect(html).not.toContain("PR #");
});

test("only live assistant prose embeds an Apparition UUID, leaving code and links inert", () => {
  const marker = "[[apparition:2a281042-5ad0-46c1-b3d2-3bc82c4c6a51]]";
  const text = [
    "Picks " + marker,
    "`" + marker + "`",
    "[" + marker + "](https://example.org)",
    "```\n" + marker + "\n```",
    "[[apparition:not-an-id]]",
  ].join("\n\n");
  const show = (role: "user" | "assistant" | "activity") =>
    renderToStaticMarkup(
      <ChatMarkdown
        row={{ role, text }}
        options={{
          apparition: async () => {
            throw new Error("Unexpected read");
          },
        }}
      />,
    );
  const html = show("assistant");
  expect(html.match(/class="chat-scene"/g)).toHaveLength(1);
  expect(html).toContain("Picks ");
  expect(html).toContain("[[apparition:not-an-id]]");
  expect(html).toContain("<code>" + marker + "</code>");
  expect(show("user")).not.toContain("chat-scene");
  expect(show("activity")).not.toContain("chat-scene");
  expect(render(marker)).toContain("Open this scene in Overseer on desktop.");
  expect(render("Picks " + marker)).not.toContain(marker);
  expect(render(text)).toContain("<code>" + marker + "</code>");
  expect(show("user")).toContain(marker);
});

test("a table of another leg can only be read, and says where it can be edited, if anywhere", () => {
  const text = "```editable-table\n| Day | Plan |\n|---|---|\n| Mon | Ferry |\n```";
  const table = (sessionId: string) =>
    renderToStaticMarkup(
      <ChatMarkdown
        row={{ role: "assistant", text, sessionId }}
        options={{
          onSubmitEditableTable() {},
          writesTo: (leg) => leg === "phone",
          elsewhere: (leg) => (leg === "mac" ? "on Studio" : undefined),
        }}
      />,
    );
  expect(table("mac")).toContain("You can edit this table on Studio.");
  expect(table("mac")).not.toContain("<input");
  // An earlier leg of this device is on no other one, and its table is still not this leg's.
  expect(table("earlier")).not.toContain("You can edit");
  expect(table("earlier")).not.toContain("<input");
  expect(table("phone")).toContain("<input");
});

test("the inline scene keeps its source message when the timeline renders again", async () => {
  const id = crypto.randomUUID();
  const row: ChatTimelineRow = {
    id: "reply",
    role: "assistant",
    sessionId: "desktop",
    text: `Here. [[apparition:${id}]]`,
  };
  const requests: unknown[] = [];
  const shown = mountComponent(ChatMarkdown, {
    row,
    options: {
      apparition: async (input, _signal, source) => requests.push({ input, source }),
    },
  });
  const scene = () => {
    const { components } = (shown.tree() as RenderedElement).props;
    return [...elementTree(components.p({ children: row.text }))].find(
      ({ props }) => props.id === id,
    )!.props;
  };
  const first = scene();
  shown.setProps({ row: { ...row } });
  expect(scene().request).toBe(first.request);
  await first.request({ id });
  expect(requests).toEqual([{ input: { id }, source: { sessionId: "desktop", eventId: "reply" } }]);
});

test("a scene draws choices, details and actions, and loses the controls on fallback", () => {
  const taps: unknown[] = [];
  const shown = mountComponent(SceneContent, {
    snapshot: {
      id: crypto.randomUUID(),
      revision: 1,
      title: "Lunch",
      body: "Pick one",
      presented: false,
      scene: {
        layout: "row",
        position: "center",
        motion: "none",
        selected: "one",
        items: [
          {
            id: "one",
            title: "Garden",
            detail: "By the lake",
            actions: [{ id: "hours", label: "Hours" }],
          },
        ],
      },
    },
    status: "ready",
    failed: false,
    interact: (...args) => taps.push(args),
    close() {},
  });
  expect(shown.markup()).toContain("Garden");
  expect(shown.markup()).toContain("By the lake");
  for (const button of elementTree(shown.tree()))
    if (button.type === "button" && !button.props["aria-label"]) shown.fire(button, "onClick");
  expect(taps).toEqual([["one"], ["one", "hours"]]);
  shown.setProps({ status: "offline" });
  expect(shown.markup()).toContain("Garden");
  expect(shown.markup()).toContain("Retrying");
  for (const button of elementTree(shown.tree()))
    if (button.type === "button" && !button.props["aria-label"])
      expect(button.props.disabled).toBe(true);
  shown.setProps({ status: "refused" });
  expect(shown.markup()).toContain("Scene unavailable on this device.");
  expect(shown.markup()).not.toContain("<button");
  expect(shown.markup()).not.toContain("Garden");
});

test("a message keeps its parts when what it is shown with changes", () => {
  const text = "```editable-table\n| Day |\n|---|\n| Mon |\n```";
  const row: ChatTimelineRow = { id: "row", role: "assistant", text, sessionId: "phone" };
  const shown = mountComponent(ChatMarkdown, { row, options: {} });
  const parts = () => (shown.tree() as RenderedElement).props.components;
  const before = parts();
  shown.setProps({ row: { ...row, assets: [] }, options: { assistantName: "Kate" } });
  // Another component in its place would begin anew, for example with the table as it was.
  expect(parts().pre).toBe(before.pre);
  const fence = parts().pre({}) as RenderedElement;
  expect(fence.props.options).toEqual({ assistantName: "Kate" });
});

test("unchanged mobile scenes slow down except on a call and errors always back off", () => {
  for (const outcome of ["unchanged", "error"] as const) {
    let delay = 0;
    for (const expected of [2000, 4000, 8000, 16000, 30000, 30000]) {
      delay = scenePollDelay(delay, outcome, false);
      expect(delay).toBe(expected);
    }
    expect(scenePollDelay(delay, "changed", false)).toBe(2000);
    expect(scenePollDelay(delay, "unchanged", true)).toBe(2000);
    expect(scenePollDelay(delay, "error", true)).toBe(30000);
  }
});
