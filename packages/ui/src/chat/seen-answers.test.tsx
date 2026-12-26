import { expect, test } from "bun:test";
import { spokenRichReply } from "@overseer/operator-contract/display";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatMarkdown } from "./markdown.tsx";

/** Whether the chat shows more than words and links for this text. */
const shows = (text: string) =>
  /<(?:img|audio|video|table)|class="chat-(?:code|math-block|image)/.test(
    renderToStaticMarkup(<ChatMarkdown row={{ role: "assistant", text }} options={{}} />),
  );

test("the daemon takes no answer for plain in which the chat has something to show", () => {
  const pieces = [
    ..."ab \n[]()<>!~*:|-`.\\".split(""),
    ..."\n\n\t> \t- \thttps://a.b/c\thttp://a.b/c\twww.a.b/c\t.png\t.svg\t.bmp\t.ico\t.aac\t.aiff\t.opus\t.mid\t.weba\t.MP4\t?a=1\t#t\t```\t~~~\t$$\t[x](\t[x]\t[x]: \t[^1]\t[^1]: \t~~\t&#46;png\t%2Epng\t| - |\t:-".split(
      "\t",
    ),
  ];
  let seed = 11;
  const next = (limit: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % limit;
  };
  let seen = 0;
  for (let round = 0; round < 3_000; round++) {
    const text = Array.from({ length: 1 + next(9) }, () => pieces[next(pieces.length)]).join("");
    if (!shows(text)) continue;
    seen++;
    if (spokenRichReply(text) === undefined) throw new Error(JSON.stringify(text));
  }
  expect(seen).toBeGreaterThan(100);
});
