import { createDecisionsClassifier } from "../../packages/provider-openai/src/index.ts";
import type { TurnIntent } from "../../packages/provider-openai/src/intent.ts";

// Use the shipped no-screen question, including its developer context and abstention
// rules, in both arms. Never issue an extra POST to prepare or score a trigger.
async function offline(instruction: string, answers: unknown[] = []) {
  let request!: { input: [object]; questions: object[] };
  const classify = createDecisionsClassifier({
    apiKey: "offline",
    fetch: (async (_, init) => {
      request = JSON.parse(String(init?.body));
      return Response.json({ answers });
    }) as typeof fetch,
  });
  const intent = await classify({
    activeTask: instruction,
    dialogue: [{ role: "user", text: "test" }],
  });
  if (!request) throw new Error("Missing active question");
  return { request, intent };
}

export async function activeQuestion(instruction: string) {
  const { request } = await offline(instruction);
  return {
    item: { ...request.input[0], id: "msg_current" },
    trigger: {
      type: "decisions",
      event_type: "session.input_transcript.delta",
      decisions: { questions: request.questions },
    },
  };
}

export type Delta = { id: string; at: number; text: string };
export type Prediction = { source: string; at: number; answers: unknown[] };
export type Verdict = { start: number; at: number; intent: TurnIntent };

// One scripted user turn, one task, one input trigger. The last source is known only
// retrospectively. Refuse ambiguous traces instead of rewarding an earlier guess.
export async function measure(
  end: number,
  deltas: Delta[],
  predictions: Prediction[],
  standalone: Verdict[],
) {
  const last = deltas.at(-1);
  const post = standalone[0];
  if (
    !last ||
    !post ||
    standalone.length !== 1 ||
    last.at > post.start ||
    post.start < end ||
    post.at < post.start ||
    deltas.some((d, i) => !d.id || (i > 0 && d.at < deltas[i - 1]!.at)) ||
    new Set(deltas.map((d) => d.id)).size !== deltas.length
  )
    throw new Error("Expected one ordered follow-up and one standalone decision");

  const rows = await Promise.all(
    deltas.map(async (d) => {
      const matches = predictions.filter((p) => p.source === d.id);
      const hit = matches[0];
      if (matches.length > 1 || (hit && hit.at < d.at)) throw new Error("Ambiguous result");
      const answer = hit?.answers[0] as
        | { type?: string; name?: string; choice?: string; confidence?: number }
        | undefined;
      if (!hit || hit.answers.length !== 1 || answer?.type !== "choice" || answer.name !== "intent")
        return { text: d.text, deltaMs: d.at - end };
      const { intent } = await offline("test", hit.answers);
      return {
        text: d.text,
        deltaMs: d.at - end,
        answerMs: hit.at - end,
        choice: answer.choice,
        confidence: answer.confidence,
        intent,
      };
    }),
  );
  const final = rows.at(-1)!;
  return {
    rows,
    standalone: post.intent,
    standaloneMs: post.at - end,
    boundaryMs: post.start - end,
    trigger: final.intent ?? "missing",
    // Upper bound at the existing turn boundary, with a matching confident
    // prediction already cached. Missing or divergent results save no POST here.
    savedMs:
      final.intent === post.intent &&
      post.intent !== "unsure" &&
      final.answerMs !== undefined &&
      end + final.answerMs <= post.start
        ? post.at - post.start
        : 0,
  };
}
