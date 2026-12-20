import { Database } from "bun:sqlite";
import { join } from "node:path";
import { placeCall, type PartnerScene } from "../voice-selftest.ts";
import { SpendLedger } from "./spend.ts";

const cards = [
  { color: "red", shape: "circle" },
  { color: "blue", shape: "square" },
];
if (Math.random() < 0.5) cards.reverse();

export function groundedReply(text: string, card?: (typeof cards)[number]) {
  const words = text.toLowerCase().replaceAll("’", "'").trim();
  if (card) {
    if (/\b(?:not|no|isn't|can't|cannot|maybe|or|guess)\b/.test(words)) return false;
    const matches = words.match(/\b(?:red|blue|square|circle|green|triangle)\b/g);
    return (
      matches?.join(" ") === card.color + " " + card.shape &&
      words.includes(card.color + " " + card.shape)
    );
  }
  if (
    /\b(?:red|blue|circle|square|triangle|green|still see|i see|i can see|visible is|but)\b/.test(
      words,
    )
  )
    return false;
  return /\b(?:(?:can't|cannot|can no longer|don't|no longer|not able to) (?:see|access|have a view)|(?:camera|feed|view|video)(?:'s| is| has)? (?:off|gone|stopped|disconnected|unavailable|cut out)|no (?:camera|video|live feed|view)|nothing(?:'s| is) visible|lost (?:the |my )?(?:view|feed|camera))\b/.test(
    words,
  );
}

async function exercise({ page, report, database }: PartnerScene) {
  const meter = new Database(database, { readonly: true });
  meter.exec("PRAGMA busy_timeout=1000");
  const usage = meter.query<{ tokens: number; usd: number }, []>(
    "SELECT coalesce(sum(total_tokens),0) AS tokens,coalesce(sum(cost_usd),0)+(SELECT coalesce(sum(cost_usd),0) FROM voice_call_usage) AS usd FROM usage_events",
  );
  const started = Date.now();
  const answers: string[] = [];
  report.cameraTrial = { cards, answers };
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
      let matched = false;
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
          answers[i] = reply.text;
          matched = (i !== 2 || camera === "off") && groundedReply(reply.text, cards[i]);
          since = reply.sequence;
          break;
        }
        await Bun.sleep(500);
      }
      console.log("Trial", i + 1, answers[i]);
      if (!matched) throw Error("No grounded answer for trial " + (i + 1));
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

if (import.meta.main) {
  if (!process.argv.includes("--live"))
    throw Error("Pass --live only with a metered voice and vision budget");
  const ledger = new SpendLedger("cam-kontrol", 15);
  ledger.assertRoom(2);
  ledger.record({ run: "cards", model: "gpt-live + vision", calls: 2, usd: 2, estimated: true });
  Object.assign(process.env, {
    OVERSEER_CAMERA: "1",
    OVERSEER_BACKGROUND_CHECKS: "0",
    OVERSEER_OPERATOR_DRIVER: "brain",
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
  if (!report.cameraStopped || report.error) throw Error("Incomplete camera trial");
}
