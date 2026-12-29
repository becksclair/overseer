import { expect, test } from "bun:test";
import type { SessionCall, SessionRequest } from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import type { IdentifiedRow } from "./model.ts";
import {
  ChatSearch,
  excerpt,
  find,
  findables,
  isRead,
  newestFirst,
  readUntil,
  termsOf,
} from "./search.tsx";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 28, 9, minute)).toISOString();
const row = (id: string, minute: number, text: string, more: Partial<IdentifiedRow> = {}) =>
  ({ id, role: "user", text, createdAt: at(minute), ...more }) satisfies IdentifiedRow;
const answer = (id: string, minute: number, text: string, more: Partial<IdentifiedRow> = {}) =>
  row(id, minute, text, { role: "assistant", ...more });
const call = (more: Partial<SessionCall> = {}): SessionCall => ({
  callId: "c1",
  legs: ["leg-1", "leg-2"],
  startedAt: at(10),
  endedAt: at(20),
  brief: { state: "ready", text: "You planned the trip to the island." },
  ...more,
});
/** A request whose answer, by its event, was told on the call. */
const told = (eventId: string): SessionRequest => ({
  id: `request for ${eventId}`,
  state: "done",
  isTold: true,
  results: [{ at: at(13), by: "answer", isTold: true, eventIds: [eventId] }],
  made: [],
  lookedAt: [],
});
const places = (rows: IdentifiedRow[], calls: SessionCall[], query: string) =>
  find(findables(rows, calls), termsOf(query)).map(({ id, inTranscript }) =>
    inTranscript ? `${id} in the transcript` : id,
  );
const matches = (query: string, text: string) =>
  places([row("it", 1, text)], [], query).length === 1;

const show = (text: string, query: string) =>
  excerpt(row("it", 1, text), termsOf(query))
    .map((part) => (part.match ? `<${part.text}>` : part.text))
    .join("");

test("everything that was said or written is found once, where the owner can open it", () => {
  const rows = [
    row("typed", 1, "Which ferry goes to the island?"),
    row("spoken", 11, "The ferry, please.", { voiceLeg: "leg-1" }),
    row("working", 12, "Reading the ferry timetable", { role: "activity", taskId: "t1" }),
    answer("answer", 13, "The ferry leaves at nine.", { taskId: "t1", endsTask: true }),
    answer("reply", 14, "The ferry leaves at nine, she says.", { voiceLeg: "leg-2" }),
    answer("late", 30, "The ferry company wrote back."),
    row("line", 30, "Reading about the ferry company", { role: "activity", taskId: "t2" }),
    row("elsewhere", 31, "Another ferry.", { voiceLeg: "leg-of-an-unknown-call" }),
  ];
  const known = call({ requests: [told("answer")] });
  expect(places(rows, [known], "ferry")).toEqual([
    "typed",
    "spoken in the transcript",
    "answer",
    "reply in the transcript",
    "late",
    "elsewhere",
  ]);
  expect(places(rows, [known], "planned")).toEqual(["call:c1"]);
  expect(places(rows, [call({ brief: { state: "writing" } })], "planned")).toEqual([]);
  // Without the call, its turns and answers are messages of the chat.
  expect(places(rows, [], "nine")).toEqual(["answer", "reply"]);
});

test("a word is found in any case, order and accent, and as part of a longer one", () => {
  const text = "The **harbour** Café in Łódź, see [its page](https://example.org/menu).";
  for (const query of ["CAFE", "café", "page harbour", "harb", "harbour cafe", "  its\u00a0page "])
    expect(matches(query, text)).toBe(true);
  for (const query of ["", "   ", "harbour tea", "**", "example.org"])
    expect(matches(query, text)).toBe(false);
  // One Greek letter has another form at the end of a word.
  expect(matches("ΚΟΣ", "Ο κόσμος")).toBe(true);
  // What was sent beside the words has a name, too.
  const assets = [{ id: "a", kind: "file" as const, title: "tide-table.pdf" }];
  expect(places([answer("file", 1, "Here.", { assets })], [], "tide")).toEqual(["file"]);
});

test("what was found is listed by the time it shows, newest first", () => {
  const known = call({ requests: [told("answer")] });
  const rows = [
    row("before", 5, "a"),
    row("spoken", 11, "a", { voiceLeg: "leg-1" }),
    row("typed", 12, "a"),
    // It has no time of its own to show, only when it came.
    row("untimed", 0, "a", { createdAt: undefined, seenAt: Date.parse(at(13)) }),
    answer("answer", 14, "a"),
    row("last word", 15, "a", { voiceLeg: "leg-2" }),
    // It changed long after it appeared, where it still stands.
    row("edited", 40, "a", { firstCreatedAt: at(16) }),
    row("same time", 16, "a"),
  ];
  expect(newestFirst(findables(rows, [known])).map(({ id }) => id)).toEqual([
    "same time",
    "edited",
    "last word",
    "answer",
    "untimed",
    "typed",
    "spoken",
    "call:c1",
    "before",
  ]);
});

test("a row that changes is searched by its new words", () => {
  const before = row("it", 1, "At nine.");
  expect(places([before], [], "nine")).toEqual(["it"]);
  expect(places([{ ...before, text: "At ten." }], [], "nine")).toEqual([]);
});

test("a long conversation is read in pieces, without reading any message twice", () => {
  const all = findables(
    Array.from({ length: 5 }, (_, index) => row(`${index}`, index, `*Line* ${index}`)),
    [],
  );
  let clock = 0;
  const now = () => clock++;
  readUntil(all, 2, now);
  expect(all.map(isRead)).toEqual([true, true, false, false, false]);
  clock = 0;
  readUntil(all, 2, now);
  expect(all.map(isRead)).toEqual([true, true, true, true, false]);
  clock = 0;
  readUntil(all, 2, now);
  expect(all.every(isRead)).toBe(true);
});

test("an excerpt shows the words where they are, and says that more is around them", () => {
  expect(show("The Café is open until ten.", "ten cafe")).toBe("The <Café> is open until <ten>.");
  // Letters that fold to more or fewer of them do not move the marks.
  expect(show("ﬁve ﬁne İzmir cafe\u0301s", "izmir cafe")).toBe("ﬁve ﬁne <İzmir> <cafe\u0301>s");
  expect(show("Ο ΚΟΣΜΟΣ μας", "κόσμος")).toBe("Ο <ΚΟΣΜΟΣ> μας");
  // Words that overlap mark every letter once.
  expect(show("bananas", "banan nanas").replaceAll("><", "")).toBe("<bananas>");
  expect(show("bananas here", "bananas nan")).toBe("<bananas> here");

  const words = "one two three four five six seven eight nine ten ".repeat(20);
  const long = show(`${words}the green gate ${words}`, "gate");
  expect(long).toMatch(/^… .*the green <gate> one .*…$/u);
  expect(long.length).toBeLessThan(260);
  const joined = show(`${"a".repeat(3_000)}gate${"b".repeat(3_000)}`, "gate");
  expect(joined).toContain("<gate>");
  expect(joined.length).toBeLessThan(260);
});

test("a search says that older messages are still read, or could not be, with what it found", () => {
  const rows = [row("a", 1, "The ferry leaves at nine."), row("b", 2, "Another ferry.")];
  readUntil(findables(rows, []), Number.POSITIVE_INFINITY);
  const search = (query: string, earlier?: "reading" | "failed") =>
    renderToStaticMarkup(
      <ChatSearch
        rows={rows}
        calls={[]}
        outsideCalls={[]}
        earlier={earlier}
        assistantName="Kate"
        lastQuery={query}
        onQuery={() => {}}
        onChoose={() => {}}
        onClose={() => {}}
      />,
    );
  expect(search("ferry")).toContain("2 results, newest first");
  expect(search("nine", "reading")).toContain("1 result so far. Still reading earlier messages…");
  expect(search("train", "reading")).toContain(">Still reading earlier messages…");
  expect(search("train", "reading")).not.toContain("Nothing found");
  const failed = search("ferry", "failed");
  expect(failed).toContain("2 results so far. Earlier messages could not be read.");
  expect(failed).toContain("Try again");
  expect(search("", "reading")).not.toContain("reading");
});

test("what is not loaded up to its beginning yet is not found", () => {
  const rows = [row("early", 1, "The ferry."), row("late", 9, "The ferry again.")];
  const found = findables(rows, [], [], Date.parse(at(1)));
  expect(found.map(({ id }) => id)).toEqual(["late"]);
});
