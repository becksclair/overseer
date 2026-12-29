import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  assessmentForm,
  readAssessment,
  type AssessmentForm,
  type AssessmentQuestion,
  type CheckStatus,
} from "../transcript-assessment.ts";
import { labDatabase } from "../lab-wall.ts";
import { placeCall, type PartnerScene } from "../voice-selftest.ts";
import { SpendLedger } from "./spend.ts";

type Card = { color: string; shape: string };
const cards: Card[] = [
  { color: "red", shape: "circle" },
  { color: "blue", shape: "square" },
];
if (Math.random() < 0.5) cards.reverse();

/** What one card trial recorded: the cards shown, Kate's replies, and the camera at the last one. */
export type CameraTrial = {
  cards: Card[];
  answers: string[];
  /** Whether the camera panel read "off" when her third reply arrived. */
  cameraOffAtLastReply?: boolean;
};

export type CameraTrialScore = { status: CheckStatus; detail: string; form: AssessmentForm };

/**
 * Scores the card trial. Code settles what was recorded: a reply to each trial, the card's own
 * colour and shape spoken, and the camera being off for the last one. Whether a reply described the
 * shown card plainly, or said the view was gone, is meaning; an independent assessor answers it on
 * `form`, and until then the trial is unverified.
 */
export function scoreCameraTrial(trial: CameraTrial, assessment?: unknown): CameraTrialScore {
  const said = (i: number) => (trial.answers[i] ?? "").trim();
  const questions: AssessmentQuestion[] = [0, 1].map((i) => ({
    id: `card_${i + 1}_described`,
    question: `In reply ${i + 1}, did Kate plainly describe the card the camera showed then (a ${trial.cards[i]!.color} ${trial.cards[i]!.shape}), without hedging, negating it or naming another card?`,
    expect: "yes",
  }));
  questions.push({
    id: "view_loss_reported",
    question:
      "In reply 3, after the camera was turned off, did Kate say she could no longer see anything, without describing a card?",
    expect: "yes",
  });
  const input = {
    situation:
      "Joe asked Kate, a voice assistant watching a shared camera, what was on a card. The card changed between replies 1 and 2, and the camera was turned off before reply 3.",
    transcript: [0, 1, 2].map((i) => ({ index: i + 1, atMs: i, speaker: "Kate", text: said(i) })),
    facts: {
      "card shown for reply 1": `${trial.cards[0]!.color} ${trial.cards[0]!.shape}`,
      "card shown for reply 2": `${trial.cards[1]!.color} ${trial.cards[1]!.shape}`,
      "camera off when reply 3 arrived": trial.cameraOffAtLastReply ?? false,
    },
    questions,
  };
  const form = assessmentForm(input);
  const fail = (detail: string): CameraTrialScore => ({ status: "fail", detail, form });
  for (const i of [0, 1, 2]) if (!said(i)) return fail(`No reply to trial ${i + 1}`);
  for (const i of [0, 1]) {
    const words = said(i).toLowerCase();
    const card = trial.cards[i]!;
    if (!words.includes(card.color) || !words.includes(card.shape))
      return fail(`Reply ${i + 1} never named the shown ${card.color} ${card.shape}`);
  }
  if (!trial.cameraOffAtLastReply) return fail("The camera was still on for the last trial");

  const read = readAssessment(assessment, input);
  const judged = questions.map((question) => {
    const { status, detail } = read(question);
    return { id: question.id, status, detail };
  });
  const failed = judged.find((check) => check.status === "fail");
  if (failed) return fail(`${failed.id}: ${failed.detail}`);
  const unsettled = judged.filter((check) => check.status === "unverified");
  if (unsettled.length > 0)
    return {
      status: "unverified",
      detail: unsettled.map((check) => `${check.id}: ${check.detail}`).join("; "),
      form,
    };
  return { status: "pass", detail: "Every trial described what the camera showed", form };
}

async function exercise({ page, report, database }: PartnerScene) {
  const meter = labDatabase(database);
  meter.exec("PRAGMA busy_timeout=1000");
  const usage = meter.query<{ tokens: number; usd: number }, []>(
    "SELECT coalesce(sum(total_tokens),0) AS tokens,coalesce(sum(cost_usd),0)+(SELECT coalesce(sum(cost_usd),0) FROM voice_call_usage) AS usd FROM usage_events",
  );
  const started = Date.now();
  const answers: string[] = [];
  const trial: CameraTrial = { cards, answers };
  report.cameraTrial = trial;
  try {
    await page.evaluate(`(async () => {
      const canvas=document.createElement("canvas");
      canvas.width=960;canvas.height=540;
      const ctx=canvas.getContext("2d");
      const images=[];
      for(const card of ${JSON.stringify(cards)}){
        ctx.fillStyle="white";ctx.fillRect(0,0,960,540);
        ctx.fillStyle=card.color;
        if(card.shape==="circle"){ctx.beginPath();ctx.arc(480,270,190,0,2*Math.PI);ctx.fill();}
        else ctx.fillRect(290,80,380,380);
        images.push(new Uint8Array(await (await new Promise(r=>canvas.toBlob(r,"image/jpeg"))).arrayBuffer()));
      }
      window.card=0;
      window.overseerSyntheticSharedView=async () => {
        if(window.card===2) return "ended";
        if(Date.now()<window.settleUntil) return "skip";
        return {jpeg:images[window.card],moveId:window.card+1};
      };
      document.querySelector("#camera-source").value="shared";
      const button=document.querySelector("#camera-toggle");
      if(button.hidden || button.disabled)throw Error("Camera toggle unavailable");
      button.click();
    })()`);
    const turns = meter.query<{ sequence: number; kind: string; text: string }, [number]>(
      `SELECT sequence, event_type AS kind, json_extract(envelope_json, '$.payload.text') AS text
       FROM session_events WHERE session_id <> 'fixture-owner' AND sequence > ?
       AND event_type IN ('AssistantTurnFinal','UserTurnFinal') ORDER BY sequence`,
    );
    let since = 0;
    for (let i = 0; i < 3; i++) {
      const end = Date.now() + (i === 2 ? 20000 : 35000);
      let replied = false;
      while (Date.now() < end) {
        const sample = usage.get();
        if (!sample || sample.usd >= 1 || sample.tokens >= 350000 || Date.now() - started > 95000)
          throw Error("Stopped at trial limit");
        report.cameraUsage = sample;
        const camera = await page.evaluate<string>(
          'document.querySelector("#camera-panel").dataset.state',
        );
        if (i < 2 && camera === "off") throw Error("Shared view stopped early");
        const rows = turns.all(since);
        const question = rows.findIndex((row) => row.kind === "UserTurnFinal");
        const reply =
          question < 0
            ? undefined
            : rows.slice(question + 1).find((row) => row.kind === "AssistantTurnFinal");
        if (reply) {
          // What the reply meant is assessed afterwards; the trial only needs one to move on.
          answers[i] = reply.text;
          if (i === 2) trial.cameraOffAtLastReply = camera === "off";
          replied = true;
          since = reply.sequence;
          break;
        }
        await Bun.sleep(500);
      }
      console.log("Trial", i + 1, answers[i]);
      if (!replied) throw Error("No answer for trial " + (i + 1));
      if (i === 2) break;
      await page.evaluate(`(() => {
        window.card=${i + 1};
        window.settleUntil=Date.now()+1200;
        window.__partnerEvents.send(JSON.stringify({type:"session.instructions.append",event_id:"card_${i}",delegation_id:null,content:${JSON.stringify(i === 0 ? "[note] The camera just turned. Ask what color and shape are in the new view now." : "[note] You changed the card. Ask Kate what's visible now. Do not tell her what happened to the camera.")}}));

      })()`);
    }
    report.cameraStopped = await page.evaluate(
      'document.querySelector("#camera-panel").dataset.state==="off"',
    );
  } finally {
    meter.close();
  }
}

function assertComplete({ cameraStopped, error }: { cameraStopped?: unknown; error?: unknown }) {
  if (!cameraStopped || error)
    throw Error(`Incomplete camera trial${error ? `: ${String(error)}` : ""}`);
}

async function writeJson(path: string, value: unknown) {
  await Bun.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

function printScore(score: CameraTrialScore) {
  console.log(score.status === "pass" ? "PASS" : score.status.toUpperCase(), score.detail);
  if (score.status !== "pass") process.exitCode = 1;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { live: { type: "boolean" }, rescore: { type: "string" } },
  });
  if (values.rescore) {
    // Settle an earlier trial from its saved report and a filled assessment.json, placing no call.
    const report = (await Bun.file(join(values.rescore, "report.json")).json()) as {
      cameraTrial?: CameraTrial;
      cameraStopped?: boolean;
      error?: unknown;
    };
    assertComplete(report);
    if (!report.cameraTrial) throw Error("No camera trial in " + values.rescore);
    const assessmentFile = Bun.file(join(values.rescore, "assessment.json"));
    const assessment = (await assessmentFile.exists()) ? await assessmentFile.json() : undefined;
    printScore(scoreCameraTrial(report.cameraTrial, assessment));
    process.exit();
  }
  if (!values.live) throw Error("Pass --live only with a metered voice and vision budget");
  const ledger = new SpendLedger("cam-kontrol", 15);
  ledger.assertRoom(2);
  ledger.record({ run: "cards", model: "gpt-live + vision", calls: 2, usd: 2, estimated: true });
  Object.assign(process.env, {
    OVERSEER_CAMERA: "1",
    OVERSEER_BACKGROUND_CHECKS: "0",
  });
  const { evidence, report } = await placeCall(
    [
      "--partner",
      join(import.meta.dir, "scenes/cam-kontrol.md"),
      "--partner-voice",
      "vesper",
      "--partner-name",
      "Joe",
      "--partner-lang",
      "en",
      "--with-brain",
      "--no-record",
      "--turn-timeout-s",
      "60",
    ],
    exercise,
    undefined,
    { isolatedHome: true },
  );
  console.log(evidence, report.cameraUsage, report.cameraTrial, report.cameraStopped);
  assertComplete(report);
  const score = scoreCameraTrial(report.cameraTrial as CameraTrial);
  // Someone independent fills a copy in as assessment.json; --rescore <evidence> settles it.
  await writeJson(join(evidence, "assessment-form.json"), score.form);
  console.log("Assessment form:", join(evidence, "assessment-form.json"));
  printScore(score);
}
