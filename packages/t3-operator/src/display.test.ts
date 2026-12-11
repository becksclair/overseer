import { expect, test } from "bun:test";
import { readDisplayTool } from "./display.ts";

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

test("execute keeps HTML measurement screenshots private and displays other tool media", () => {
  const screenshot = { type: "image", mimeType: "image/png", data: "YWJj" };
  const measurements = {
    width: 728,
    contentHeight: 390,
    capturedHeight: 390,
    consoleMessages: [],
    screenshot: { mimeType: "image/png", width: 728, height: 390 },
  };
  const content = [{ type: "text", text: JSON.stringify(measurements) }, screenshot];
  const wrapped = (code: string, blocks: unknown[] = [screenshot]) =>
    JSON.stringify({ toolName: "execute", input: { code }, output: { content: blocks } });
  expect(
    readDisplayTool(output("execute", { content, structuredContent: measurements })),
  ).toBeUndefined();
  expect(readDisplayTool(output("execute", { content }))).toBeUndefined();
  const previewCode = 'return await tools["t3-code-thread_1.html_preview"](args)';
  expect(readDisplayTool(wrapped(previewCode))).toBeUndefined();
  const chart = { ...screenshot, name: "chart.png", data: "ZGVm" };
  expect(readDisplayTool(wrapped(previewCode, [...content, chart]))?.assets).toEqual([
    { type: "bytes", mime: "image/png", base64: chart.data, title: chart.name },
  ]);
  expect(
    readDisplayTool(wrapped('return await tools["media.generate"](args)'))?.assets,
  ).toHaveLength(1);
});
