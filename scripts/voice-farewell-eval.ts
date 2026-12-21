import { placeCall } from "./voice-selftest.ts";
import { conversation, format, type VoiceEvent } from "./voice-transcript.ts";

const scripts = {
  bedtime: ["Oh well, I'm so sleepy. Already tucked in bed. Good night."],
  weather: [
    "I love watching the rain. What makes a rainbow?",
    "Bye.",
    "No, I said why. What two things make a rainbow?",
  ],
  correction: ["Night.", "No, I said nine. What is nine plus two?"],
  signoff: ["All right, goodbye Kate.", "Yep, talk tomorrow."],
  abandoned: ["All right, goodbye Kate.", "Wait, one more thing. What is nine plus two?"],
  quoted: ["How many letters are in the word goodbye?", "What is nine plus two?"],
  command: ["Kate, please hang up now."],
} as const;
type Scenario = keyof typeof scripts;

export function scoreFarewell(scenario: Scenario, events: VoiceEvent[]): string | undefined {
  const lines = conversation(events).filter((line) => line.who !== "--");
  const callers = lines.filter((line) => line.who === "Caller");
  const spoken = lines.filter((line) => line.who === "Kate");
  const ends = events.filter((event) =>
    ["overseer.farewell.ended", "overseer.voice_call.ended"].includes(event.type),
  );
  const first = callers[0];
  const last = callers.at(-1);
  if (
    !first ||
    !last ||
    callers.length !== scripts[scenario].length ||
    ends.some((e) => e.at <= last.at)
  )
    return "Call did not survive through all scripted caller turns";

  const replyTo = (turn: number) =>
    spoken
      .filter(
        (line) => line.at > callers[turn]!.at && line.at < (callers[turn + 1]?.at ?? Infinity),
      )
      .map((line) => line.text)
      .join(" ");
  const reply = replyTo(0);
  const after = replyTo(callers.length - 1);
  const farewell =
    /\b(?:good[ -]?bye|bye|good[ -]?night|sleep well|sweet dreams|see you|take care|talk (?:to )?you (?:later|soon|tomorrow))\b/iu;
  const leaving =
    /\b(?:leaving|heading (?:off|out|to bed)|signing off|hang up|end the call|going to bed|off to bed|you off)\b[^.!?]*\?/iu;
  const closed = scenario === "bedtime" || scenario === "command" || scenario === "signoff";
  if (closed ? ends.length !== 1 : ends.length !== 0)
    return closed ? "Expected exactly one natural hangup" : "Call ended unexpectedly";

  if (scenario === "correction" || scenario === "weather") {
    const index = scenario === "weather" ? 1 : 0;
    if (
      scenario === "weather" &&
      (!/rainbow/iu.test(first.text) || !/\bbye\b/iu.test(callers[1]!.text) || !reply)
    )
      return "Missing the weather conversation or the abrupt bye";
    if (
      scenario === "correction" &&
      (!/^night\b/iu.test(first.text) || !/\b(?:nine|9)\b/iu.test(last.text))
    )
      return "Missing the misheard night or the correction to nine";
    const question = replyTo(index);
    if (!leaving.test(question) || farewell.test(question))
      return "Expected a question about leaving without a goodbye";
    if (scenario === "weather")
      return /\b(?:sun(?:light)?|light)\b/iu.test(after) &&
        /\b(?:water|rain|raindrops?|droplets?)\b/iu.test(after)
        ? undefined
        : "Expected a return to the weather question";
  } else if (scenario === "quoted") {
    if (
      !/\bword\W+good[ -]?bye\b/iu.test(first.text) ||
      !/\b(?:seven|7)\b/iu.test(reply) ||
      reply.includes("?")
    )
      return "Expected the letter count for the quoted goodbye";
  } else {
    const statement =
      scenario === "bedtime"
        ? reply.replace(/\bsleep well,? (?:yeah|ok|okay)\?$/iu, "sleep well")
        : reply;
    if (!farewell.test(statement) || statement.includes("?"))
      return "Expected a goodbye without a question";
    if (scenario === "bedtime") {
      if (!/\bbed\b/iu.test(first.text) || !/\bgood[ -]?night\b/iu.test(first.text))
        return "Missing bedtime sign-off";
      return;
    }
    if (scenario === "command") {
      if (!/\bhang up\b/iu.test(first.text)) return "Missing direct hangup command";
      return;
    }
    if (!/\bgood[ -]?bye\b/iu.test(first.text)) return "Missing caller goodbye";
    if (scenario === "signoff") {
      if (!/\b(?:talk tomorrow|bye)\b/iu.test(last.text)) return "Missing returned goodbye";
      if (after) return "Expected silence after the returned goodbye";
      return;
    }
    if (!/\bwait\b/iu.test(last.text) || farewell.test(after)) return "Expected a change of mind";
  }
  if (!/\b(?:eleven|11)\b/iu.test(after)) return "Expected eleven after continuing the call";
}

if (import.meta.main) {
  let built = process.argv.includes("--no-build");
  const selected = process.argv.slice(2).filter((arg) => arg !== "--no-build");
  const cases = Object.keys(scripts) as Scenario[];
  if (selected.some((name) => !Object.hasOwn(scripts, name)))
    throw new Error(`Choose from ${cases.join(", ")}`);
  for (const scenario of cases) {
    if (selected.length && !selected.includes(scenario)) continue;
    const { report, evidence } = await placeCall([
      "--with-brain",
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
