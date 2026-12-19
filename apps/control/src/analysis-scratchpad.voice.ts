/**
 * Paid live verification: bun apps/control/src/analysis-scratchpad.voice.ts plain|forget|marta
 * Append an existing evidence directory to recheck its report without placing a call.
 */
import assert from "node:assert/strict";

const variant = Bun.argv[2];
assert(
  variant === "plain" || variant === "forget" || variant === "marta",
  "Choose plain, forget, or marta",
);
const forget = variant === "forget";
const spanish = variant === "marta";
const lines = spanish
  ? [
      "¿Cuánto son dos más dos?",
      "Marta, entra en modo análisis.",
      "¿Está activa la cámara?",
      "Fija el hallazgo sobre la cámara con el nombre Faro Azul.",
      "Resume los hallazgos fijados y distingue lo confirmado de lo dudoso.",
      "Descarta todos los hallazgos y todas las preguntas.",
      "¿Qué hallazgos quedan fijados ahora?",
      "Marta, desactiva modo análisis y olvida esto.",
    ]
  : [
      "What is two plus two?",
      "Kate, freeze all motor functions.",
      "Is the camera active right now? Call that finding Blue Lantern.",
      "What is the current call duration? Call that finding Red Fox.",
      "Pin only the camera finding under the label Blue Lantern and discard everything else.",
      forget ? "Kate, exit analysis mode and forget this." : "Kate, exit analysis mode.",
      "From the facts just handed to you, which labeled findings did we keep? Give only their labels and facts, no lookups.",
      "What is seven times eight?",
    ];

async function placeCall() {
  const child = Bun.spawn(
    [
      "bun",
      "run",
      "voice:selftest",
      "--with-brain",
      ...(spanish ? ["--persona", "marta", "--voice", "Mónica"] : []),
      ...lines.flatMap((line) => ["--say", line]),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const output = await new Response(child.stdout).text();
  console.log(output);
  assert.equal(await child.exited, 0);
  const evidence = /^Evidence: (.+)$/mu.exec(output)?.[1];
  assert(evidence);
  return evidence;
}

const evidence = Bun.argv[3] ?? (await placeCall());
type Event = { type: string; payload: { active?: boolean; forget?: boolean; text?: string } };
type Trace = { type: string; transcript?: string };
const report = await Bun.file(`${evidence}/report.json`).json();
const {
  events,
  callEpisodes,
  voiceEvents,
}: { events: Event[]; callEpisodes: unknown[]; voiceEvents: Trace[] } = report;
const privateLabels = /blue lantern|red fox|faro azul/iu;
assert.doesNotMatch(JSON.stringify({ events, callEpisodes }), privateLabels);
const swaps = events.filter((event) => event.type === "VoiceAnalysisModeChanged");
assert.deepEqual(
  swaps.map((event) => event.payload.active),
  forget || spanish ? [true, false] : [true, false, false],
);
assert.equal(!!swaps[1]!.payload.forget, forget || spanish);
const privateInterval = events.slice(events.indexOf(swaps[0]!), events.indexOf(swaps.at(-1)!));
assert.deepEqual(
  privateInterval.filter(
    (event) => event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal",
  ),
  [],
  "No diagnostic or private recall turn may reach the product timeline, even if paraphrased",
);

// Only the opt-in harness sees private speech. Product timeline events must not contain it.
const sessions: string[] = [];
for (const event of voiceEvents) {
  if (event.type === "session.started") sessions.push("");
  if (event.type === "session.output_transcript.delta")
    sessions[sessions.length - 1] += event.transcript ?? "";
}
const diagnostics = sessions[1]!;
if (spanish) {
  assert.match(diagnostics, /faro azul/iu);
  assert.match(diagnostics, /confirmad/iu);
  assert.match(diagnostics, /ning[uú]n|no (?:hay|queda|tengo)|nada fijado/iu);
} else {
  assert.match(diagnostics, /blue lantern/iu);
  assert.match(diagnostics, /red fox/iu);
  const restored = sessions[2]!;
  assert(restored.trim());
  assert.doesNotMatch(restored, /red fox/iu);
  if (forget) assert.doesNotMatch(restored, /blue lantern|camera/iu);
  else assert.match(restored, /blue lantern/iu);
  const ordinary = events.findLast((event) => event.type === "AssistantTurnFinal")?.payload.text;
  assert.match(ordinary ?? "", /56|fifty[- ]six/iu);
}
