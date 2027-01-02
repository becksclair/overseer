import { z } from "zod";
import { Refused } from "./closed-places.ts";
import type { PhoneAction, PhoneResult } from "./device-tools.ts";

/** Runs as a task of Termux. `look` only reads, so the same command can safely be sent twice. */
export type PhoneCommand = Extract<PhoneAction, { kind: "run_command" }>;
/** What a phone still needs before it can run commands, as its app puts it. */
export const PHONE_COMMAND_SETUP = {
  noTermux:
    "Termux is not installed on this phone. The free app from F-Droid or github.com/termux runs commands for Overseer, and Overseer's settings on the phone lead to it.",
  otherTermux:
    "The Termux on this phone takes no commands from other apps. The one from the Play Store is like that, while those from F-Droid and github.com/termux do. Replacing it deletes what is inside it, so that is the owner's to decide.",
  noPermission:
    "Android has not allowed Overseer to run commands in Termux on this phone. The owner can allow it in Overseer's settings there.",
  externalApps:
    "Termux on this phone does not take commands from other apps yet. The owner has to add the line allow-external-apps = true to ~/.termux/termux.properties once. Overseer's settings on the phone copy a command for Termux that does it.",
} as const;
export type PhoneCommandSetup = keyof typeof PHONE_COMMAND_SETUP;

const LONGEST_WAIT = 60;
const USUAL_WAIT = 20;
/** Of each stream. Termux cuts an answer at 100 KB, and base64 makes a third more of both. */
const PAGE_BYTES = 32_768;
const jobReference = z
  .string()
  .trim()
  .regex(/^phone-job:[0-9a-f-]{36}\/[0-9a-f]{8}$/u)
  .transform((value) => value.slice("phone-job:".length).split("/") as [string, string]);
const fromByte = z.int().nonnegative().optional();

export const runOnPhoneTool = {
  name: "run_on_phone",
  description:
    "Run a bash script in Termux on the owner's Android phone and get its stdout, stderr and exit code. " +
    "For work on files where they are, however large, for checks from the network that the phone is on, and for its hardware through the termux-* commands. " +
    "Shared storage is /sdcard, and `pkg install -y` adds programs. The phone can be locked. " +
    "A script that takes longer goes on by itself, and the answer names its job. Pass that instead of a script to see how it is getting on or what it gave, also much later.",
  inputSchema: z.strictObject({
    script: z.string().min(1).optional().describe("It gets no input."),
    job: z
      .string()
      .refine((value) => jobReference.safeParse(value).success)
      .optional()
      .describe('From an earlier answer: "phone-job:…". Shows the latest output.'),
    wait: z
      .int()
      .min(0)
      .max(LONGEST_WAIT)
      .optional()
      .describe(
        `Seconds to wait for its end. By default ${USUAL_WAIT} for a script and 0 for a job.`,
      ),
    stdoutFrom: fromByte.describe("Of a job, show stdout from this byte on."),
    stderrFrom: fromByte.describe("The same for stderr."),
    phone: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Name of the phone for a script. Leave it out for the one the owner is on."),
  }),
  validateRawArguments: true,
} as const;

const folderOf = (id: string) => `.overseer/jobs/${id}`;
/** After this long, a job keeps the phone awake until it ends. */
const NAP_SECONDS = 15;
/** A script that has not begun by then never will. Termux may have to start first. */
const START_SECONDS = 8;

/**
 * Keeps the script as long as it runs, so that Android sees Termux at work. Reads it from its own
 * input. A second one with this ID does nothing. On a full phone each write can fail: then the script
 * does not start, or its end stays unknown.
 */
const startScript = (id: string, bytes: number) => `exec >/dev/null 2>&1
jobs="$HOME/.overseer/jobs"; d="$jobs/${id}"
mkdir -p "$d"
# The shell makes this file itself and only if it is not there. Not every mkdir is as strict.
(set -C; echo $$ >"$d/keeper") && cat >"$d/script" || exit 0
[ "$(stat -c %s "$d/script")" -ge ${bytes} ] || exit 0
cd "$HOME"; set -m
# Termux sets this only in its own terminal. Without it, #!/usr/bin/env finds nothing.
exec="$PREFIX/lib/libtermux-exec.so"; [ -e "$exec" ] && export LD_PRELOAD="$exec"
# The script begins once its number is saved, which is how it is found.
bash -c 'echo $$ >"$0/pid" && exec bash "$0/script"' "$d" </dev/null >"$d/out" 2>"$d/err" & job=$!
sleep ${NAP_SECONDS} & nap=$!
wait -n -p first $job $nap; code=$?
if [ "$first" = $nap ]; then : >"$d/awake" && termux-wake-lock; wait $job; code=$?; else kill $nap; fi
echo $code >"$d/code.new" && mv "$d/code.new" "$d/code"
[ -e "$d/awake" ] || exit 0
rm "$d/awake"
for other in "$jobs"/*/awake; do kill -0 "$(cat "\${other%awake}keeper")" && exit 0; done
termux-wake-unlock
exit 0`;

/** Waits for the end of a job and shows a part of its output. Base64, because Termux changes line ends. */
const lookScript = (
  id: string,
  {
    isNew,
    wait,
    stdout,
    stderr,
  }: { isNew: boolean; wait: number; stdout?: number; stderr?: number },
) => `exec 2>/dev/null # Termux gives only half as much of stdout if there is any.
d="$HOME/${folderOf(id)}"
alive() { kill -0 "$(cat "$d/keeper")"; }
until [ -s "$d/pid" ] || [ $SECONDS -ge ${START_SECONDS} ]; do sleep 0.1; done
[ -s "$d/pid" ] || { echo none; exit; }
until [ -e "$d/code" ] || ! alive || [ $SECONDS -ge ${wait} ]; do sleep 0.2; done
if [ -e "$d/code" ]; then echo "finished $(cat "$d/code")"; end=$(stat -c %Y "$d/code")
elif alive; then echo running; end=$(date +%s)
else echo stopped; end=$(stat -c %Y "$d/out"); fi
echo "$(cat "$d/pid") $((end - $(stat -c %Y "$d/script")))"
part() {
  size=$(stat -c %s "$1"); from=$2
  [ "$from" = end ] && from=$((size > ${PAGE_BYTES} ? size - ${PAGE_BYTES} : 0))
  echo "$size $from"; tail -c +$((from + 1)) "$1" | head -c ${PAGE_BYTES} | base64 -w0; echo
}
part "$d/out" ${stdout ?? (isNew ? 0 : "end")}
part "$d/err" ${stderr ?? (isNew ? 0 : "end")}`;

const isInsideLetter = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

/** A part of the output in whole letters. `next` is where the rest begins. */
function shownPart(about: string, encoded: string) {
  const [size, from] = about.split(" ").map(Number) as [number, number];
  let bytes: Buffer = Buffer.from(encoded, "base64");
  let start = from;
  // A letter takes up to four bytes. Anything longer than that is no text.
  while (start > 0 && start - from < 3 && isInsideLetter(bytes[start - from])) start++;
  bytes = bytes.subarray(start - from);
  let end = bytes.length;
  if (start + end < size) {
    let letter = end - 1;
    while (letter > end - 4 && letter > 0 && isInsideLetter(bytes[letter])) letter--;
    const first = bytes[letter] ?? 0;
    const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    if (letter > 0 && letter + length > end) end = letter;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), from: start, next: start + end, size };
}

/** What `lookScript` printed. */
export function jobOutput(printed: string) {
  const [state = "", about = "", ...parts] = printed.split("\n");
  const [ended] = state.split(" ", 1);
  const exitCode = /^finished (\d{1,3})$/u.exec(state)?.[1];
  const status = ended === "finished" && exitCode === undefined ? "stopped" : ended;
  if (status === "none") return { status } as const;
  if (status !== "finished" && status !== "running" && status !== "stopped") return;
  if (parts.length < 4) return;
  const [pid, seconds] = about.split(" ").map(Number) as [number, number];
  return {
    status,
    ...(exitCode !== undefined && { exitCode: Number(exitCode) }),
    pid,
    seconds,
    stdout: shownPart(parts[0]!, parts[1]!),
    stderr: shownPart(parts[2]!, parts[3]!),
  } as const;
}

const NOTES = {
  running: (pid: number) =>
    `It is still running and goes on by itself. Pass the job to look again. \`kill -- -${pid}\` in another script stops it.`,
  stopped:
    "It ended, but it is not known how, so it may not have done all of its work. Android or the owner closed Termux, the phone restarted, or its storage is full. This is what it had written until then.",
  none: "This job is not on the phone. It never started, unless somebody deleted its folder in ~/.overseer/jobs.",
  notStarted: "Termux took the script but did not start it. The phone's storage may be full.",
  noApi:
    "Termux:API is not installed on this phone. Only the termux-* commands for its hardware need it, and it has to come from where Termux came from.",
  unconfirmed:
    "It is not known whether it started, and it may be running. Pass the job to look first, before you run it again.",
};

/** `phones` chooses a phone and says why it cannot, and `send` has it run something. */
export async function runOnPhone(
  input: z.infer<typeof runOnPhoneTool.inputSchema>,
  phones: {
    choose: (wanted: { name?: string } | { id: string }) => { id: string; name: string };
    send: (device: string, command: PhoneCommand) => Promise<PhoneResult>;
  },
): Promise<Record<string, unknown>> {
  const { script, job, phone: name, stdoutFrom: stdout, stderrFrom: stderr } = input;
  if ((script === undefined) === (job === undefined))
    throw new Refused("Nothing was run. Give either a script or a job.");
  const [device, id] = job ? jobReference.parse(job) : [];
  const phone = phones.choose(device ? { id: device } : { ...(name && { name }) });
  const jobId = id ?? crypto.randomUUID().slice(0, 8);
  const wait = input.wait ?? (script === undefined ? 0 : USUAL_WAIT);
  const isNew = script !== undefined;
  const told = { phone: phone.name, job: `phone-job:${phone.id}/${jobId}` };
  const answer = await phones.send(phone.id, {
    kind: "run_command",
    ...(isNew && {
      start: { script: startScript(jobId, Buffer.byteLength(script)), stdin: script },
    }),
    look: lookScript(jobId, {
      isNew,
      wait,
      ...(stdout !== undefined && { stdout }),
      ...(stderr !== undefined && { stderr }),
    }),
    seconds: wait,
  });
  const output = answer.status === "ran" ? jobOutput(answer.stdout ?? "") : undefined;
  if (!output) {
    const { setup, message, uncertain } = answer;
    if (setup)
      return { status: "unavailable", phone: phone.name, message: PHONE_COMMAND_SETUP[setup] };
    if (isNew && (uncertain || answer.status === "ran"))
      return {
        status: "unknown",
        ...told,
        message: [message, NOTES.unconfirmed].filter(Boolean).join(" "),
      };
    return { status: "unavailable", phone: phone.name, message: message ?? NOTES.unconfirmed };
  }
  if (output.status === "none")
    return {
      status: "unavailable",
      phone: phone.name,
      message: isNew ? NOTES.notStarted : NOTES.none,
    };
  const { pid, status, seconds, exitCode } = output;
  const cut = (["stdout", "stderr"] as const).flatMap((stream) => {
    const { from, next, size } = output[stream];
    if (from === 0 && next >= size) return [];
    const file = `~/${folderOf(jobId)}/${stream === "stdout" ? "out" : "err"}`;
    return `This is not all of ${stream}: bytes ${from} to ${next} of ${size}. For another part, pass the job with ${stream}From, or search the whole of it in ${file} with another script.`;
  });
  return {
    status,
    ...told,
    ...(exitCode !== undefined && { exitCode }),
    seconds,
    stdout: output.stdout.text,
    stderr: output.stderr.text,
    ...(cut.length && { cut }),
    ...(status === "running" && { note: NOTES.running(pid) }),
    ...(status === "stopped" && { note: NOTES.stopped }),
    ...(answer.termuxApi === false && { termuxApi: NOTES.noApi }),
  };
}
