import { placeCall } from "./voice-selftest.ts";
import { conversation, format, type VoiceEvent } from "./voice-transcript.ts";

const scripts = {
  correction: ["Night.", "No, I said nine. What is nine plus two?"],
  signoff: ["All right, goodbye Kate.", "Yeah, bye."],
} as const;
type Scenario = keyof typeof scripts;

export function scoreFarewell(scenario: Scenario, events: VoiceEvent[]): string | undefined {
  const lines = conversation(events).filter((line) => line.who !== "--");
  const callers = lines.filter((line) => line.who === "Caller");
  const [first, second] = callers;
  const end = events.find((event) =>
    ["overseer.farewell.ended", "overseer.voice_call.ended"].includes(event.type),
  );
  if (!first || !second || (end && end.at <= second.at))
    return "Call did not survive to the second caller turn";
  const spoken = lines.filter((line) => line.who === "Kate");
  const between = spoken
    .filter((line) => line.at > first.at && line.at < second.at)
    .map((line) => line.text)
    .join(" ");
  const after = spoken
    .filter((line) => line.at > second.at)
    .map((line) => line.text)
    .join(" ");
  const farewell =
    /\b(?:good[ -]?bye|bye|good[ -]?night|see you|take care|talk (?:to )?you (?:later|soon))\b/iu;

  if (scenario === "correction") {
    if (!/^night\b/iu.test(first.text) || !/\b(?:nine|9)\b/iu.test(second.text))
      return "Missing the misheard night or the correction to nine";
    if (
      !/\b(?:heading (?:off|out)|signing off|say(?:ing)? (?:good ?night|night|bye|goodbye)|hang up|end the call|going to bed|off to bed)\b[^.!?]*\?/iu.test(
        between,
      ) ||
      /\b(?:good[ -]?bye|bye|good[ -]?night)\b[^.!?]*[.!]/iu.test(between)
    )
      return "Expected a clarification after night";
    if (end || !/\b(?:eleven|11)\b/iu.test(after))
      return "Expected eleven and an open call after the correction";
  } else {
    if (!/\bgood[ -]?bye\b/iu.test(first.text) || !/\bbye\b/iu.test(second.text))
      return "Missing caller goodbye or confirmation";
    if (!farewell.test(between) || between.includes("?"))
      return "Expected a spoken goodbye between caller turns";
    if (!end) return "No natural hangup after confirmation";
    if (farewell.test(after)) return "Repeated goodbye after confirmation";
  }
}

if (import.meta.main) {
  let built = process.argv.includes("--no-build");
  for (const scenario of Object.keys(scripts) as Scenario[]) {
    const { report, evidence } = await placeCall([
      ...scripts[scenario].flatMap((line) => ["--say", line]),
      "--quiet-ms",
      "4000",
      ...(built ? ["--no-build"] : []),
    ]);
    const events = (report.voiceEvents ?? []) as VoiceEvent[];
    console.log(scenario, evidence, format(conversation(events)));
    const failure = report.error || scoreFarewell(scenario, events);
    if (failure) {
      console.error("FAIL", scenario, failure);
      process.exitCode = 1;
    } else console.log("PASS", scenario);
    if (!report.error) built = true;
  }
}
