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
const { events, callEpisodes }: { events: Event[]; callEpisodes: unknown[] } = await Bun.file(
  `${evidence}/report.json`,
).json();
assert.doesNotMatch(JSON.stringify(callEpisodes), /blue lantern|red fox|faro azul/iu);
const swaps = events.filter((event) => event.type === "VoiceAnalysisModeChanged");
assert.deepEqual(
  swaps.map((event) => event.payload.active),
  [true, false],
);
const exit = swaps[1]!;
assert.equal(!!exit.payload.forget, forget || spanish);
const spoken = (turns: Event[]) =>
  turns
    .filter((event) => event.type === "AssistantTurnFinal")
    .map((event) => event.payload.text)
    .join(" ");
const analysis = events.slice(events.indexOf(swaps[0]!), events.indexOf(exit));
const diagnostics = spoken(analysis);
if (spanish) {
  const summary = analysis.findIndex(
    (event) => event.type === "UserTurnFinal" && /resume/iu.test(event.payload.text ?? ""),
  );
  const discard = analysis.findIndex(
    (event) => event.type === "UserTurnFinal" && /descarta/iu.test(event.payload.text ?? ""),
  );
  assert(summary > 0 && discard > summary);
  assert.match(spoken(analysis.slice(0, summary)), /faro azul/iu);
  assert.match(spoken(analysis.slice(summary, discard)), /confirmad/iu);
  assert.match(spoken(analysis.slice(discard)), /ning[uú]n|no (?:hay|queda|tengo)|nada fijado/iu);
} else {
  assert.match(diagnostics, /blue lantern/iu);
  assert.match(diagnostics, /red fox/iu);
  const restored = spoken(events.slice(events.indexOf(exit) + 1));
  assert(restored.trim());
  assert.doesNotMatch(restored, /red fox/iu);
  if (forget) assert.doesNotMatch(restored, /blue lantern|camera/iu);
  else assert.match(restored, /blue lantern/iu);
}
