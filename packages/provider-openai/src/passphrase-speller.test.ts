import { expect, test } from "bun:test";
import { createPassphraseSpeller } from "./passphrase-speller.ts";

type Sent = { url: string; body: Record<string, any>; input: Record<string, any> };

/** The next one, or the last again. */
const next = <T>(from: T[]) => (from.length > 1 ? from.shift() : from[0]);

/** Answers each list and each check with the next of these, or the last. */
function answering(lists: unknown[], checks: Record<string, string>[] = []) {
  const sent: Sent[] = [];
  const fetcher = (async (url, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push({ url: String(url), body, input: JSON.parse(body.input[0].content[0].text) });
    const answer = body.text.format.name === "spellings" ? { parts: next(lists) } : next(checks);
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    return Response.json({
      status: "completed",
      output: [{ content: [{ type: "output_text", text }] }],
    });
  }) as typeof fetch;
  return { sent, write: createPassphraseSpeller({ apiKey: "fixture", fetch: fetcher }) };
}

test("joins what the lists hold, and keeps what most checks confirm", async () => {
  const { sent, write } = answering(
    [
      [{ part: "grey", spellings: ["gray"] }],
      [{ part: "seventeen", spellings: ["17", "one seven"] }],
      [{ part: "grey", spellings: ["gray"] }],
    ],
    [
      { pair_1: "same", pair_2: "same", pair_3: "other" },
      { pair_1: "same", pair_2: "other", pair_3: "same" },
      { pair_1: "unsure", pair_2: "same", pair_3: "other" },
    ],
  );
  expect(await write("seventeen grey boats")).toEqual([
    { part: "grey", spellings: ["gray"] },
    { part: "seventeen", spellings: ["17"] },
  ]);
  expect(sent).toHaveLength(6);
  expect(sent.at(-1)!.input.pairs).toEqual({
    pair_1: { owner_wrote: "grey", other_way: "gray" },
    pair_2: { owner_wrote: "seventeen", other_way: "17" },
    pair_3: { owner_wrote: "seventeen", other_way: "one seven" },
  });
  // OpenAI alone gets it, as data, and is asked to keep nothing.
  for (const { url, body, input } of sent) {
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(body.store).toBe(false);
    expect(body.instructions).not.toContain("seventeen grey");
    expect(input.passphrase).toBe("seventeen grey boats");
  }
});

test("asks for no check of nothing", async () => {
  const { sent, write } = answering([[]]);
  expect(await write("quiet orchard")).toEqual([]);
  expect(sent).toHaveLength(3);
});

test("no error quotes the passphrase", async () => {
  const fetcher = (async () =>
    Response.json({
      status: "completed",
      output: [{ content: [{ type: "output_text", text: "quiet orchard" }] }],
    })) as unknown as typeof fetch;
  const error = await createPassphraseSpeller({ apiKey: "fixture", fetch: fetcher })(
    "quiet orchard",
  ).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(Bun.inspect(error)).not.toMatch(/quiet|orchard/u);
});
