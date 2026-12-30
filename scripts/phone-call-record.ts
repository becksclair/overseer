/**
 * What the records of a live call to a phone menu show, for a listener who has given a verdict on the
 * sound alone. It states facts and judges nothing.
 *
 *   bun scripts/phone-call-record.ts <folder of a run>
 */
import { copyFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { labText } from "./lab-wall.ts";
import type { CallLanguage } from "../packages/protocol/src/index.ts";
import { MACHINES, type Press } from "./phone-menu-rehearsal.ts";

type Row = { at: string; type: string } & Record<string, any>;
/** The parts of `call.json` that are needed here. */
type Call = {
  language: CallLanguage;
  ended: string;
  presses: Press[];
  machine: { who: string; text: string }[];
  forTheOwner: { messages: { at: number; text: string }[]; ofCalls: string[] };
};

const rowsOf = (text: string) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const quoted = (text: string) => text.trim().replace(/^/gmu, "> ");
const list = (lines: string[]) => (lines.length ? lines.join("\n") : "Nothing.");

export function recordOf(call: Call, rows: Row[], recordingFrom: number): string {
  const second = (at: string | number, lessMs = 0) =>
    ((new Date(at).getTime() - lessMs - recordingFrom) / 1_000).toFixed(1);
  const of = (type: string) => rows.filter((row) => row.type === type);

  const said = of("turn")
    .toSorted((a, b) => a.startMs - b.startMs)
    .map(
      ({ role, text, startMs, endMs }) =>
        `- ${(startMs / 1_000).toFixed(1)} to ${(endMs / 1_000).toFixed(1)} s, ${role === "assistant" ? "Assistant" : "The line"}: ${text.trim()}`,
    );
  const sent = of("phone_call.tool").filter(({ name }) => name === "send_dtmf");
  const keys = sent.map(({ at, menuKeys, step }, index) => {
    const press = call.presses[index];
    const took = !press
      ? "nothing is known of what the line did with it"
      : press.isTaken
        ? "the line took it"
        : "the line did not take it and said that the choice was wrong";
    const after =
      press?.afterOptionMs === undefined
        ? ""
        : `, ${(press.afterOptionMs / 1_000).toFixed(1)} s after the menu had offered it`;
    return `- ${second(at)} s: ${menuKeys ?? "other keys"}, sent ${step ? "by the work that the voice had handed over" : "as the menu was read"}${after}; ${took}`;
  });
  const asked = of("request").map(({ at }) => `${second(at)} s`);
  const told = of("told")
    .filter(({ kind }) => kind !== "instructions")
    .map(
      ({ at, kind, content }) =>
        `- ${second(at)} s, ${kind === "commentary" ? "aloud" : "silent"}:\n\n\`\`\`text\n${content.trim()}\n\`\`\`\n`,
    );
  const hangUps = of("tool")
    .filter(({ name }) => name === "end_phone_call")
    .map(
      ({ at, durationMs, result }) =>
        `- Asked for at ${second(at, durationMs)} s. ${result?.ended ? "The line closed" : "It was turned down"} at ${second(at)} s.`,
    );

  return `# What the records of this call show

Times are seconds of the recording, correct to about a second. Everything here comes from the saved records of the call, not from anybody's judgement of it.

## What the assistant was asked to do

The owner's request, word for word:

${quoted(MACHINES[call.language].brief)}

The place, its menu and all details are invented. The line is a recording that reacts to nothing but keys. No person ever picks up. It turns the first key at its main menu down once, whichever key that is.

## What the line said

This is the text of the recording, as far as it was played before a key cut it off.

${list(call.machine.map(({ who, text }) => (who === "key" ? `- Key ${text}` : `- The line: ${text}`)))}

## What was said

The transcript was made by a machine while the call went on, so single words can be wrong. The recording counts.

${list(said)}

## The keys, and what the line took

The keys are not heard on the recording.

${list(keys)}

## When the voice handed something over to be looked up or done

${asked.length ? `${asked.join(", ")}.` : "Never."}

## What reached the voice during the call

Word for word and in order. “Aloud” is a note that asks her to speak, “silent” one that she only knows. Left out are notes on tone.

${list(told)}
## The hang-up

${list(hangUps)}
- How the call ended: ${call.ended}.

## What the owner could read after the call

The last message in the chat, word for word:

${quoted(call.forTheOwner.messages.at(-1)?.text ?? "None.")}

The report of the call, word for word:

${quoted(call.forTheOwner.ofCalls.at(-1) ?? "None.")}
`;
}

/** Puts both pages beside `listener/`, where they belong once the verdict is there. */
export async function leaveRecord(folder: string) {
  const evidence = join(folder, "private");
  const [log] = await readdir(join(evidence, "diagnostics"));
  const heard: { at: number; received?: string }[] = rowsOf(
    await labText(evidence, "appended.jsonl"),
  );
  const from = heard.find(({ received }) => received === "session.started")?.at;
  if (!log || from === undefined) throw new Error("The call left no record of when it began");

  const call = JSON.parse(await labText(folder, "call.json")) as Call;
  const rows = rowsOf(await labText(evidence, join("diagnostics", log)));
  await writeFile(join(folder, "record.md"), recordOf(call, rows, from));
  await copyFile(
    join(import.meta.dir, "phone-call-second-step.md"),
    join(folder, "second-step.md"),
  );
}

if (import.meta.main) await leaveRecord(resolve(process.argv[2]!));
