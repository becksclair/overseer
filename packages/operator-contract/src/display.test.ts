import { expect, test } from "bun:test";
import { localMediaLinks, spokenRichReply } from "./display.ts";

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

test("the first Markdown definition determines the displayed media", () => {
  const markdown = "[clip][sample]\n\n[sample]: first.wav\n[sample]: second.wav";
  expect(localMediaLinks(markdown).map((link) => link.path)).toEqual(["first.wav"]);
  expect(localMediaLinks(markdown.replace("first.wav", "<>"))).toEqual([]);
});

test("one-column GFM tables stay out of speech while the surrounding prose is retained", () => {
  const table = "| Count |\n| --- |\n| **5** |";
  expect(spokenRichReply(table)).toBe("The result is in the chat.");
  expect(spokenRichReply("Before.\n\n" + table + "\n\nAfter.")).toBe("Before.\n\nAfter.");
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

test("code in a quote, a list or an indented block is not said aloud either", () => {
  expect(spokenRichReply("Run this:\n\n> ```sh\n> bun test\n> ```")).toBe("Run this:");
  expect(spokenRichReply("- Run this:\n  ```sh\n  bun test\n  ```")).toBe("Run this:");
  expect(spokenRichReply("Run this:\n\n    bun test")).toBe("Run this:");
  expect(spokenRichReply("Run `bun test`.\n\n> It takes a minute.")).toBeUndefined();
});

test("Apparition scene references remain silent in spoken replies", () => {
  const marker = "[[apparition:" + crypto.randomUUID() + "]]";
  expect(spokenRichReply("Your picks. " + marker + " " + marker)).toBe("Your picks.");
  expect(spokenRichReply(marker)).toBe("The result is in the chat.");
  expect(spokenRichReply("[[apparition:unknown]]")).toBeUndefined();
});
