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

test("fenced code in a quote or a list is not said aloud either", () => {
  expect(spokenRichReply("Run this:\n\n> ```sh\n> bun test\n> ```")).toBe("Run this:");
  expect(spokenRichReply("- Run this:\n  ```sh\n  bun test\n  ```")).toBe("Run this:");
  expect(spokenRichReply("Run `bun test`.\n\n> It takes a minute.")).toBeUndefined();
});

test("an indented paragraph is said aloud, also next to code", () => {
  const code = "\n\n```\nvoid 0\n```";
  for (const indent of ["    ", "\t"]) {
    const note = `Here is the note:\n\n${indent}Dinner is at eight. Bring the folder.`;
    expect(spokenRichReply(note)).toBeUndefined();
    expect(spokenRichReply(note + code)).toBe(
      "Here is the note:\n\nDinner is at eight. Bring the folder.",
    );
  }
});

test("the blocks of a quote or a list are said apart", () => {
  const code = "\n\n```\nvoid 0\n```";
  expect(spokenRichReply(`> Open the door.\n>\n> Close *it*.${code}`)).toBe(
    "Open the door. Close it.",
  );
  expect(spokenRichReply(`- Open the door.\n- Close it.\n  - Lock it.${code}`)).toBe(
    "Open the door. Close it. Lock it.",
  );
  expect(spokenRichReply("> Open the door.\n>\n> ```\n> void 0\n> ```\n>\n> Close it.")).toBe(
    "Open the door. Close it.",
  );
  expect(spokenRichReply(`Open the door.  \nClose it.${code}`)).toBe("Open the door. Close it.");
});

const HOST = "https://example.org";
test.each([
  ["a recording with a query", `Hear [the chime](${HOST}/chime.mp3?download=1).`],
  ["a recording with a fragment", `Hear [the chime](${HOST}/chime.mp3#t=4).`],
  ["a bare address of a picture", `The view: ${HOST}/view.png`],
  ["a bare address in a footnote", `The view.[^1]\n\n[^1]: ${HOST}/view.png`],
  ["a bare address in a crossed out line", `~~The view: ${HOST}/view.png~~`],
  ["a reference to a recording", `Hear [the chime][1].\n\n[1]: ${HOST}/chime.wav`],
  ["a drawing", `See [the plan](${HOST}/plan.svg).`],
  ["a bitmap", `See [the plan](${HOST}/plan.bmp).`],
  ["a recording in AAC", `Hear [the chime](${HOST}/chime.aac).`],
  ["a recording in Opus", `Hear [the chime](${HOST}/chime.opus).`],
  ["a table without a pipe", "Rooms\n:-"],
  ["a table without a pipe, the other way", "Rooms\n-:"],
  ["a picture without an ending", "![The view](https://example.org/view)"],
  ["an ending in percent code", "[Listen](chime%2Ewav)"],
  ["an ending as an entity", "[Listen](chime&#46;wav)"],
  ["a file URL that drops a tab", "[Listen](<file:///tmp/chime.w\tav>)"],
  ["an escaped file URL that drops a tab", "[Listen](<file\\:///tmp/chime.w\tav>)"],
  ["a formula", "$$\nx\n$$"],
  ["a formula with stars", "$$\na *b* c\n$$"],
])("%s has to be seen", (_, text) => {
  expect(spokenRichReply(text)).toBeDefined();
});

test.each([
  ["a page", `See [the hours](${HOST}/hours?from=plan.png).`],
  ["a bare address of a page", `The hours: ${HOST}/hours`],
  ["a picture that the chat only links to", "See [the view](http://example.org/view.png)."],
])("%s is only a link", (_, text) => {
  expect(spokenRichReply(text)).toBeUndefined();
});

test("a reply is never passed over that the Markdown parser finds something to see in", () => {
  const pieces = [
    ...'abc \n\n\t>-*_`~|:$%&\\[]()<>!."#1',
    ..."\n\n|    |```|~~~|$$|![|](|[[|]]|](a.png)|<https://a.b/c.|png>|.png|%2E|&#46;|png|&#36;$|file:///|https://a.b/|.svg|.opus?a|.aac#|[^1]".split(
      "|",
    ),
    ..."p\tng>|](<|[x]: |[x]|:-|-:|--|a \\| b|\\$".split("|"),
    "|\n|-|",
  ];
  let seed = 7;
  const next = (limit: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % limit;
  };
  let seen = 0;
  for (let round = 0; round < 5_000; round++) {
    const text = Array.from({ length: 1 + next(12) }, () => pieces[next(pieces.length)]).join("");
    // The character at the end alone makes sure that the parser reads the text.
    const parsed = spokenRichReply(`${text}\n\n&`) !== undefined;
    if (parsed) seen++;
    if (parsed && spokenRichReply(text) === undefined) throw new Error(JSON.stringify(text));
  }
  expect(seen).toBeGreaterThan(200);
});

test("Apparition scene references remain silent in spoken replies", () => {
  const marker = "[[apparition:" + crypto.randomUUID() + "]]";
  expect(spokenRichReply("Your picks. " + marker + " " + marker)).toBe("Your picks.");
  expect(spokenRichReply(marker)).toBe("The result is in the chat.");
  expect(spokenRichReply("[[apparition:unknown]]")).toBeUndefined();
});
