/**
 * A real voice call over a kitchen clip. The clip plays as Kate's camera in the desktop app, a
 * second voice session (Joe) asks each question on cue, and her spoken answers are scored against
 * what was true at the moment he asked.
 *
 * Usage: OPENAI_API_KEY=... FIREWORKS_API_KEY=... bun scripts/camera-eval/live-call.ts \
 *          --clip p18-05-kitchen --lane-limit-usd 3 [--questions id,id] [--no-build] [--no-judge]
 *
 * Offline: bun scripts/camera-eval/live-call.ts --rescore <live.json> --assessment <filled-cue-form.json>
 *
 * Costs about $0.60 for a four minute call. `live.json` and the recording are in the evidence
 * folder that `voice-selftest.ts` prints. They quote the call, so they stay out of the repository.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIREWORKS_BRAIN_MODEL } from "../../packages/operator-contract/src/index.ts";
import {
  clipQuestionsSchema,
  truthAt,
  type ClipQuestion,
} from "../../packages/camera-vision/src/index.ts";
import { placeCall, until, type PartnerScene } from "../voice-selftest.ts";
import { prepareWebcamClip } from "./clip-webcam.ts";
import { createOpenAIJudge, JUDGE_MODEL } from "./judge.ts";
import { cueAssessment, cueEvent, partnerScript } from "./partner-script.ts";
import { projectOpenAiKey } from "../project-env.ts";
import { EVAL_DATA, SpendLedger } from "./spend.ts";

const USD_PER_VOICE_MINUTE = 0.05;
/** Descriptions and questions, from the replay runs in docs/spikes. */
const USD_PER_CAMERA_MINUTE = 0.04;
/** An answer that has not begun this long after the question counts as none. */
const ANSWER_WITHIN_MS = 20_000;

/** One piece of a transcript, stamped with the clip time at which it arrived. */
type Words = { atMs: number; text: string };

export interface LiveAnswer {
  questionId: string;
  kind: ClipQuestion["kind"];
  asked: string;
  askedAtMs: number;
  /** What she said from the end of the question until Joe's next words. */
  said: string;
  firstWordMs: number | null;
  /** From the question to the first word after the camera's answer reached her. */
  answerMs: number | null;
  expected?: string;
  verdict?: string;
  reason?: string;
  /**
   * Whether an independent assessor confirmed Joe's words were this question. Until then the
   * answer's verdict does not count: it may answer something he never asked.
   */
  questionAsked: "pass" | "fail" | "unverified";
}

/**
 * Her words after each question. A question ends at Joe's last word of it, and her answer runs
 * until he speaks again after she has begun, so "let me look" and the answer are kept together.
 */
export function answersTo(
  asked: ReadonlyArray<{ id: string; heard: string; lastWordAtMs: number }>,
  kate: readonly Words[],
  joe: readonly Words[],
  looked: readonly number[],
): Array<Pick<LiveAnswer, "questionId" | "askedAtMs" | "said" | "firstWordMs" | "answerMs">> {
  return asked.map((question, index) => {
    const from = question.lastWordAtMs;
    const next = asked[index + 1]?.lastWordAtMs ?? Number.POSITIVE_INFINITY;
    const look = looked.find((atMs) => atMs > from && atMs < next);
    const limit = look === undefined ? from + ANSWER_WITHIN_MS : look + ANSWER_WITHIN_MS;
    const begun = kate.find(({ atMs }) => atMs > from && atMs >= (look ?? from) && atMs < limit);
    // His reaction ends her answer, but a word spoken over the start of it does not.
    const reaction = begun && joe.find(({ atMs }) => atMs > begun.atMs + 2_500);
    const end = Math.min(next, reaction?.atMs ?? (begun ? begun.atMs + ANSWER_WITHIN_MS : limit));
    const words = kate.filter(({ atMs }) => atMs > from && atMs < end);
    return {
      questionId: question.id,
      askedAtMs: from,
      said: words
        .map(({ text }) => text)
        .join("")
        .trim(),
      firstWordMs: words[0] ? words[0].atMs - from : null,
      answerMs: look !== undefined && begun ? begun.atMs - from : null,
    };
  });
}

/** Puts the clip in the page as the camera. Sent in parts: one script of 20 MB is refused. */
async function loadClip(page: PartnerScene["page"], path: string): Promise<void> {
  const base64 = (await readFile(path)).toString("base64");
  await page.evaluate("void (window.__clipParts = [])");
  for (let at = 0; at < base64.length; at += 1_000_000)
    await page.evaluate(`void window.__clipParts.push("${base64.slice(at, at + 1_000_000)}")`);
  await page.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(window.__clipParts.join("")), (c) => c.charCodeAt(0));
    delete window.__clipParts;
    const video = (window.__clip = document.createElement("video"));
    video.muted = true;
    video.style.cssText = "position:fixed;right:0;bottom:0;width:2px;opacity:0.01;pointer-events:none";
    document.body.append(video);
    video.src = URL.createObjectURL(new Blob([bytes], { type: "video/webm" }));
    await new Promise((done, fail) => {
      video.addEventListener("canplaythrough", done, { once: true });
      video.addEventListener("error", () => fail(new Error("The clip did not load")), { once: true });
    });
    window.overseerSyntheticCamera = () => {
      const stream = video.captureStream();
      // Held on its last picture rather than ended, which would turn the camera off.
      const hold = setInterval(() => {
        if (video.duration - video.currentTime > 0.3) return;
        clearInterval(hold);
        video.pause();
        window.__clipHeldAt = Date.now();
      }, 50);
      void video.play();
      return stream;
    };
  })()`);
}

/** The clip's clock, which runs on while its last picture is held, and everything said since. */
const POLL = (since: number) => `(() => {
  const clip = window.__clip;
  const now = Date.now();
  const heldMs = window.__clipHeldAt ? now - window.__clipHeldAt : 0;
  const nowMs = clip.currentTime * 1000 + heldMs;
  const trace = window.overseerSyntheticMic.trace;
  const words = trace.slice(${since}).map(({ at, type, transcript }) => ({
    atMs: nowMs - (now - at), type, text: transcript ?? "",
  }));
  return { nowMs, heldMs, seen: trace.length, words };
})()`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? undefined : args[at + 1];
  };
  if (args.includes("--rescore")) {
    const report = value("rescore");
    const assessment = value("assessment");
    if (!report || !assessment)
      throw Error("Provide --rescore <live.json> and --assessment <filled-cue-form.json>");
    const saved = (await Bun.file(report).json()) as {
      receipts: Parameters<typeof cueAssessment>[0];
      answers: LiveAnswer[];
      error?: string;
    };
    const { verdicts } = cueAssessment(saved.receipts, await Bun.file(assessment).json());
    const results = verdicts.map(({ id, status, detail }) => {
      const answer = saved.answers.find((a) => a.questionId === id);
      return {
        id,
        question: status,
        detail,
        answer: status === "pass" ? (answer?.verdict ?? "unverified") : "unverified",
      };
    });
    console.log(
      JSON.stringify(
        {
          results,
          error: saved.error,
          experience: "Requires separate independent audio assessment",
        },
        null,
        2,
      ),
    );
    process.exitCode =
      saved.error ||
      results.some((r) => r.question === "fail" || !["correct", "unverified"].includes(r.answer))
        ? 1
        : !results.length || results.some((r) => r.answer === "unverified")
          ? 2
          : 0;
    return;
  }
  const clipId = value("clip");
  const limit = Number(value("lane-limit-usd"));
  const openai = projectOpenAiKey();
  const { FIREWORKS_API_KEY: fireworks } = process.env;
  if (!clipId || !(limit > 0)) throw new Error("Give --clip <id> and --lane-limit-usd <n>");
  if (!openai || !fireworks) throw new Error("Set OPENAI_API_KEY and FIREWORKS_API_KEY");

  const clip = clipQuestionsSchema.parse(
    await Bun.file(join(import.meta.dir, "questions", `${clipId}.json`)).json(),
  );
  const wanted = value("questions")?.split(",");
  const questions = clip.questions.filter(({ id }) => !wanted || wanted.includes(id));
  if (questions.length === 0 || (wanted && questions.length !== wanted.length))
    throw new Error("Unknown question id");

  const ledger = new SpendLedger("camera-live", limit);
  const minutes = clip.durationMs / 60_000;
  const sessions = process.env.OVERSEER_VOICE_CALLER === "gpt-live" ? 2 : 1;
  ledger.assertRoom(minutes * (sessions * USD_PER_VOICE_MINUTE + USD_PER_CAMERA_MINUTE) + 0.1);

  const footage = prepareWebcamClip(join(EVAL_DATA, "footage", `${clipId}.mp4`));
  const keys = await mkdtemp(join(tmpdir(), "overseer-camera-call-"));
  const keyFile = join(keys, "fireworks");
  await writeFile(keyFile, fireworks, { mode: 0o600 });
  Object.assign(process.env, {
    OVERSEER_CAMERA: "1",
    OVERSEER_BRAIN_MODEL: FIREWORKS_BRAIN_MODEL,
    OVERSEER_FIREWORKS_KEY_FILE: keyFile,
    // Joe's small talk is made up, so there is nothing to look up.
    OVERSEER_BACKGROUND_CHECKS: "0",
  });

  const script = partnerScript({ questions });
  const joe: Words[] = [];
  const kate: Words[] = [];
  const looked: number[] = [];
  let startedAt = 0;
  const direct = async ({ page }: PartnerScene) => {
    startedAt = Date.now();
    await loadClip(page, footage);
    await page.evaluate(`document.querySelector("#camera-toggle").click()`);
    await until("the clip to play", 15_000, async () =>
      (await page.evaluate<boolean>("window.__clip.currentTime > 0")) ? true : undefined,
    );
    let seen = await page.evaluate<number>("window.overseerSyntheticMic.trace.length");
    for (;;) {
      const poll = await page.evaluate<{
        nowMs: number;
        heldMs: number;
        seen: number;
        words: Array<Words & { type: string }>;
      }>(POLL(seen));
      seen = poll.seen;
      const said = (type: string) =>
        poll.words
          .filter((word) => word.type === type && word.text)
          .map(({ atMs, text }) => ({ atMs, text }));
      const partner = said("partner.session.output_transcript.delta");
      joe.push(...partner);
      kate.push(...said("session.output_transcript.delta"));
      looked.push(
        ...poll.words
          .filter(({ type }) => type === "session.commentary.appended")
          .map(({ atMs }) => atMs),
      );
      const cue = script.advance(poll.nowMs, partner);
      if (cue) {
        console.log(`${(poll.nowMs / 1_000).toFixed(1)} s  cue ${cue.id}`);
        await page.evaluate(
          `window.__partnerEvents.send(${JSON.stringify(JSON.stringify(cueEvent(cue)))})`,
        );
      }
      // Long enough to ask the last question and hear its answer.
      if (poll.heldMs > 15_000) break;
      await Bun.sleep(150);
    }
    script.finish(clip.durationMs);
  };

  let evidence: string;
  let report: Record<string, unknown>;
  try {
    ({ evidence, report } = await placeCall(
      [
        "--partner",
        join(import.meta.dir, "scenes/kitchen-joe.md"),
        "--partner-voice",
        "vesper",
        "--partner-name",
        "Joe",
        ...(args.includes("--no-build") ? ["--no-build"] : []),
      ],
      direct,
    ));
  } finally {
    await rm(keys, { recursive: true, force: true });
    if (startedAt) {
      const spoken = (Date.now() - startedAt) / 60_000;
      const run = `live-${clipId}`;
      const usd = spoken * sessions * USD_PER_VOICE_MINUTE;
      ledger.record({ run, model: "gpt-live-1.2", calls: sessions, usd, estimated: true });
      ledger.record({
        run,
        model: "deepseek-v4p1-flash-1214",
        calls: 1,
        usd: minutes * USD_PER_CAMERA_MINUTE,
        estimated: true,
      });
    }
  }

  const receipts = script.receipts();
  // Filed by timing: what Joe said after each cue. Whether it was the question is assessed offline.
  const cueCheck = cueAssessment(receipts);
  await writeFile(
    join(evidence, "cue-assessment-form.json"),
    `${JSON.stringify(cueCheck.form, null, 2)}\n`,
  );
  const asked = receipts.cues
    .filter((cue) => cue.type === "question" && cue.status === "spoken")
    .map((cue) => ({ id: cue.id, heard: cue.heard, lastWordAtMs: cue.lastWordAtMs! }))
    .toSorted((a, b) => a.lastWordAtMs - b.lastWordAtMs);
  const judge = args.includes("--no-judge") ? undefined : createOpenAIJudge(openai);
  const answers: LiveAnswer[] = [];
  for (const answer of answersTo(asked, kate, joe, looked)) {
    const question = questions.find(({ id }) => id === answer.questionId)!;
    const truth = truthAt(question, answer.askedAtMs);
    const entry: LiveAnswer = {
      ...answer,
      kind: question.kind,
      asked: asked.find(({ id }) => id === question.id)!.heard,
      questionAsked: cueCheck.verdicts.find(({ id }) => id === question.id)?.status ?? "unverified",
      ...(truth && { expected: truth.answer }),
    };
    if (truth && judge && answer.said) {
      const { verdict, reason, usage } = await judge.judge({
        question,
        truth,
        answerText: answer.said,
      });
      ledger.recordCall(`live-${clipId}`, JUDGE_MODEL, usage);
      Object.assign(entry, { verdict, reason });
    } else if (truth && !answer.said) {
      Object.assign(entry, { verdict: "missed", reason: "She said nothing after the question." });
    }
    answers.push(entry);
  }
  await writeFile(
    join(evidence, "live.json"),
    `${JSON.stringify({ clipId, answers, receipts, cueVerdicts: cueCheck.verdicts, joe, kate, looked, error: report.error }, null, 2)}\n`,
  );

  console.log("\n| Question | Asked | Verdict | Answer after | Kate said |\n|---|---|---|---|---|");
  for (const { questionId, askedAtMs, verdict, answerMs, said, questionAsked } of answers)
    console.log(
      `| ${questionId} | ${(askedAtMs / 1_000).toFixed(1)} s | ${questionAsked === "pass" ? (verdict ?? "-") : `${verdict ?? "-"} (question ${questionAsked})`} | ${answerMs === null ? "no look" : `${(answerMs / 1_000).toFixed(1)} s`} | ${said.replace(/\s+/gu, " ")} |`,
    );
  const missed = receipts.cues.filter(({ status }) => status === "missed").map(({ id }) => id);
  if (missed.length > 0) console.log(`Not asked: ${missed.join(", ")}`);
  if (cueCheck.verdicts.some(({ status }) => status === "unverified"))
    console.log(
      `Questions unverified until someone independent fills cue-assessment-form.json in ${evidence}`,
    );
  if (report.error) {
    console.error(`The call failed: ${String(report.error)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
