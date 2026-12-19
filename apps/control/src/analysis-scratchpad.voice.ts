/**
 * Paid live verification: bun apps/control/src/analysis-scratchpad.voice.ts plain|forget|marta|work|marta-recall
 * Append an existing evidence directory to recheck its report without placing a call.
 */
import assert from "node:assert/strict";

const variant = Bun.argv[2];
assert(
  variant && ["plain", "forget", "marta", "work", "marta-recall"].includes(variant),
  "Choose plain, forget, marta, work, or marta-recall",
);
const forget = variant === "forget";
const spanish = variant.startsWith("marta");
const noRecall = forget || variant === "marta";
const lines =
  variant === "work"
    ? [
        "Kate, freeze all motor functions.",
        "Check whether the camera is active right now, and pin that finding as Blue Lantern.",
        "Kate, exit analysis mode.",
        "Ask the operator to run the command pwd and tell me the current directory. Read only.",
        "What labeled finding did we keep? Give only its label and fact.",
        "What is seven times eight?",
      ]
    : variant === "marta-recall"
      ? [
          "Marta, entra en modo análisis.",
          "Comprueba si está activa la cámara y fija el hallazgo con la etiqueta Faro Azul.",
          "Marta, desactiva modo análisis.",
          "¿Cuánto son siete por ocho?",
          "¿Qué hallazgo etiquetado conservamos? Dame solo la etiqueta y el dato.",
          "¿Cuánto son dos más dos?",
        ]
      : spanish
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
  noRecall ? [true, false] : [true, false, false, false],
);
assert.equal(!!swaps[1]!.payload.forget, noRecall);
for (let i = 0; i < swaps.length; i += 2) {
  const privateInterval = events.slice(events.indexOf(swaps[i]!), events.indexOf(swaps[i + 1]!));
  assert.deepEqual(
    privateInterval.filter(
      (event) => event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal",
    ),
    [],
    "No diagnostic or private recall turn may reach the product timeline, even if paraphrased",
  );
}
const clean = events.slice(
  events.indexOf(swaps[1]!),
  noRecall ? undefined : events.indexOf(swaps[2]!),
);
if (variant === "work") {
  assert.equal(clean.filter((e) => e.type === "TaskAccepted").length, 1);
  assert(clean.some((e) => e.type === "TaskCompleted"));
}
if (variant === "marta-recall")
  assert(
    clean.some(
      (e) => e.type === "AssistantTurnFinal" && /56|cincuenta y seis/iu.test(e.payload.text ?? ""),
    ),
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
  if (noRecall) {
    assert.match(diagnostics, /confirmad/iu);
    assert.match(diagnostics, /ning[uú]n|no (?:hay|queda|tengo)|nada fijado/iu);
  } else {
    assert.match(sessions[3] ?? "", /faro azul/iu);
    assert.match(sessions[4] ?? "", /cuatro|4/iu);
  }
} else {
  assert.match(diagnostics, /blue lantern/iu);
  if (variant !== "work") assert.match(diagnostics, /red fox/iu);
  const restored = sessions[forget ? 2 : 3]!;
  assert(restored.trim());
  assert.doesNotMatch(restored, /red fox/iu);
  if (forget) assert.doesNotMatch(restored, /blue lantern|camera/iu);
  else assert.match(restored, /blue lantern/iu);
  const ordinary = events.findLast((event) => event.type === "AssistantTurnFinal")?.payload.text;
  assert.match(ordinary ?? "", /56|fifty[- ]six/iu);
}
