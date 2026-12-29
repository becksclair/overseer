/**
 * Looks for the texts and contacts that arrived last in the logs of the phone and the computer.
 * It prints how often each kind was found and never what it was, so its output can be shared.
 *
 *   bun scripts/check-texts-not-logged.ts --ledger <file> --device <adb serial>
 *     [--app com.heliasar.overseer] [--unit <user service>] [--folder <diagnostics>]... [--texts 1]
 *
 * Send the phone a text first, and wait for it to arrive. `--texts` is how many of the newest to look
 * for. The ledger is only read. Android and the messages app keep logs of their own, so what other
 * apps wrote on the phone is counted apart and does not fail the check.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openToRead } from "../apps/control/src/ledger-log.ts";
import { isSameNumber } from "../apps/control/src/phone-records.ts";

const { values } = parseArgs({
  options: {
    ledger: { type: "string" },
    device: { type: "string" },
    app: { type: "string", default: "com.heliasar.overseer" },
    unit: { type: "string" },
    folder: { type: "string", multiple: true, default: [] },
    texts: { type: "string", default: "1" },
  },
});
const { ledger: file, device, app, unit, folder: folders } = values;
if (!file || !device) throw new Error("Give the ledger with --ledger and the phone with --device");

type Row = { at: number; address: string; text: string };
function wanted() {
  using ledger = openToRead(file!);
  const texts = ledger
    .query<Row, [number]>("SELECT at, address, text FROM phone_texts ORDER BY at DESC LIMIT ?")
    .all(Number(values.texts));
  if (!texts.length) throw new Error("No text has arrived yet");
  const contacts = ledger
    .query<{ name: string; number: string }, []>(`
      SELECT DISTINCT json_extract(person.value, '$.name') AS name, number.value AS number
      FROM phone_contacts, json_each(contacts) AS person,
        json_each(person.value, '$.numbers') AS number
    `)
    .all();
  if (!contacts.length) throw new Error("No contacts have arrived yet");
  return { texts, contacts };
}
/** A log can have a number with or without its country, spaces and dashes. */
const digits = (value: string) => value.replace(/\D/gu, "");
const isLong = (value: string) => value.length >= 7;
const escaped = (value: string) => [value, JSON.stringify(value).slice(1, -1)];

const { texts, contacts } = wanted();
/** Enough of a number to tell whose it is, with its country or without. */
const ending = (number: string) => digits(number).slice(-9);
const looksFor: Record<string, { in: "words" | "digits"; values: string[] }> = {
  "message text": { in: "words", values: texts.flatMap(({ text }) => escaped(text)) },
  "a number in it": {
    in: "words",
    values: texts.flatMap(({ text }) => text.match(/\d{4,}/gu) ?? []),
  },
  sender: {
    in: "words",
    values: [
      ...texts.map(({ address }) => address),
      ...contacts
        .filter(({ number }) => texts.some(({ address }) => isSameNumber(number, address)))
        .map(({ name }) => name),
    ].flatMap(escaped),
  },
  "sender's number": {
    in: "digits",
    values: texts.map(({ address }) => ending(address)).filter(isLong),
  },
  "number of any contact": {
    in: "digits",
    values: contacts.map(({ number }) => ending(number)).filter(isLong),
  },
};

async function run(...command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [out, , code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.slice(0, 4).join(" ")} failed (${code})`);
  return out;
}
const adb = (...args: string[]) => run("adb", "-s", device, ...args);

let found = 0;
function look(where: string, log: string, isOurs = true) {
  const lines = log.split("\n").map((line) => ({
    words: line,
    // One separator can stand within a number. Two numbers side by side stay two.
    digits: line.replace(/(?<=\d)[ ()./-](?=\d)/gu, ""),
  }));
  const counts = Object.entries(looksFor).map(([kind, traces]) => {
    const known = [...new Set(traces.values.filter(Boolean))];
    const hits = lines.filter((line) => known.some((value) => line[traces.in].includes(value)));
    if (isOurs) found += hits.length;
    return `${kind} ${hits.length}`;
  });
  console.log(`${where} (${lines.length} lines): ${counts.join(", ")}`);
}

const since = new Date(texts.at(-1)!.at - 60_000);
const id = (await adb("shell", "pm list packages -U"))
  .split("\n")
  .find((line) => line.startsWith(`package:${app} `))
  ?.match(/uid:(\d+)/u)?.[1];
if (!id) throw new Error(`${app} is not on that phone`);
look("Overseer on the phone", await adb("logcat", "-b", "all", "-d", `--uid=${id}`));
look("Everything on the phone", await adb("logcat", "-b", "all", "-d"), false);
if (unit)
  look(
    "The daemon's journal",
    await run(
      "journalctl",
      "--user",
      "-u",
      unit,
      "--no-pager",
      "-o",
      "cat",
      "--since",
      `@${Math.floor(since.getTime() / 1000)}`,
    ),
  );
for (const folder of folders)
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && Bun.file(path).lastModified >= since.getTime())
      look(`Diagnostics, ${entry.name}`, await Bun.file(path).text());
  }
console.log(
  found ? `FOUND in ${found} lines of Overseer's own logs` : "Nothing in Overseer's own logs",
);
process.exitCode = found ? 1 : 0;
