import { expect, test } from "bun:test";
import { localMediaLinks, readDisplayTool, spokenRichReply } from "./display.ts";

const output = (toolName: string, result: unknown) =>
  JSON.stringify({ toolName, input: { text: "hidden input" }, output: result });

test("only a completed reader-facing result supplies its display content", () => {
  const chart = { htmlRender: { attachmentId: "owned-chart", title: "Signal", height: 240 } };
  for (const envelope of [
    chart,
    { structuredContent: chart },
    [{ type: "text", text: JSON.stringify(chart) }],
  ]) {
    expect(readDisplayTool(output("mcp__t3_code__html_render", envelope))).toEqual({
      text: "",
      assets: [
        {
          type: "t3-attachment",
          id: "owned-chart",
          title: "Signal",
          mime: "text/html",
          height: 240,
        },
      ],
    });
  }
  expect(readDisplayTool(output("mcp__another_server__html_render", chart))).toBeUndefined();
  expect(
    readDisplayTool(output("t3-code.html_render", { isError: true, structuredContent: chart })),
  ).toBeUndefined();
  expect(
    readDisplayTool(output("execute", { sentMessage: "```mermaid\nflowchart LR\nA-->B\n```" })),
  ).toMatchObject({ text: expect.stringContaining("flowchart"), assets: [] });
});

test("native Codex generated files and media-bearing tool blocks omit private inputs", () => {
  expect(
    readDisplayTool(
      output("image_gen.imagegen", { status: "completed", savedPath: "/out/fox.png" }),
    ),
  ).toEqual({
    text: "",
    assets: [{ type: "path", path: "/out/fox.png", title: "Generated image", generated: true }],
  });
  expect(
    readDisplayTool(output("unknown", { status: "completed", savedPath: "/data.png" })),
  ).toBeUndefined();
  const blocks = [
    { type: "audio", mimeType: "audio/wav", data: "YWJj", name: "chime.wav" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "ZGVm" } },
  ];
  expect(readDisplayTool(output("media.generate", { content: blocks }))).toEqual({
    text: "",
    assets: [
      { type: "bytes", mime: "audio/wav", base64: "YWJj", title: "chime.wav" },
      { type: "bytes", mime: "image/png", base64: "ZGVm", title: "Image" },
    ],
  });
  expect(readDisplayTool(output("t3_code.html_preview", { content: blocks }))).toBeUndefined();
});

test("Markdown media recognizes embedded files, gallery thumbnails and quoted destinations", () => {
  const text = [
    "![plot](<.overseer-media/plot one.png>) and [clip][audio].",
    "[![thumbnail](thumb.png)](https://example.org/full)",
    "`![literal](secret.png)` and ![remote](https://example.org/remote.png)",
    "```\n![literal](not-shown.png)\n```",
    "[audio]: file:///tmp/chime%20one.wav",
  ].join("\n\n");
  const links = localMediaLinks(text);
  expect(links.map((r) => [r.path, text.slice(r.start, r.end)])).toEqual([
    [".overseer-media/plot one.png", "![plot](<.overseer-media/plot one.png>)"],
    ["/tmp/chime one.wav", "[clip][audio]"],
    ["thumb.png", "![thumbnail](thumb.png)"],
  ]);
});

test("visual finals keep the narrative and omit code, tables and media destinations from speech", () => {
  const markdown =
    "Here is the recording.\n\n[Listen][sample]\n\n[sample]: file:///tmp/file.wav\n\n```mermaid\nflowchart LR\nA-->B\n```\n\n| A | B |\n|---|---|\n| 4 | 5 |";
  expect(spokenRichReply(markdown)).toBe("Here is the recording.");
  expect(spokenRichReply("The build passed.")).toBeUndefined();
  expect(spokenRichReply("See [the instructions](https://example.org/readme).")).toBeUndefined();
  expect(spokenRichReply("```js\nvoid 0\n```")).toBe("The result is in the chat.");
  expect(spokenRichReply("![Chart](chart.png) Revenue grew 20%.\n\nDone.")).toBe(
    "Revenue grew 20%.\n\nDone.",
  );
  expect(spokenRichReply("[clip.wav](clip.wav) is the intro; the build passed.")).toBe(
    "is the intro; the build passed.",
  );
});
