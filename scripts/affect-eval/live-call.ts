/**
 * End-to-end live Joe-and-Kate voice call verification over spliced affect-eval footage.
 *
 * Plays a spliced sequence as Kate's synthetic camera in the real Electron desktop app, streams
 * the matching 15 fps extracted MediaPipe + acoustic samples synchronized to the video clock via
 * `window.overseerSyntheticAffect`, runs real `overseerd` with `OVERSEER_CAMERA=1` and
 * `OVERSEER_CAMERA_AFFECT=1`, records the call + transcripts, and audits the local diagnostics log
 * to prove zero facial cues, blendshapes, embeddings, or affect text ever leaked.
 *
 * Usage:
 *   OPENAI_API_KEY=... OVERSEER_FIREWORKS_KEY_FILE=... \
 *     bun scripts/affect-eval/live-call.ts --sequence tune-acute-distress-owner-01 --lane-limit-usd 2 [--no-build]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FIREWORKS_BRAIN_MODEL } from "../../packages/operator-contract/src/index.ts";
import { prepareWebcamClip } from "../camera-eval/clip-webcam.ts";
import { placeCall, until, type PartnerScene } from "../voice-selftest.ts";
import { loadExtractedTimeline } from "./extract-features.ts";
import { SequenceLabelFileSchema, type SequenceLabelFile } from "./sequence-schema.ts";
import { AFFECT_EVAL_DATA, SpendLedger } from "./spend.ts";

const USD_PER_VOICE_MINUTE = 0.05;
const USD_PER_CAMERA_MINUTE = 0.04;

type Words = { atMs: number; text: string };

interface LiveDiagnosticAudit {
  diagnosticsFiles: string[];
  affectEvents: number;
  leakedTerms: string[];
}

function findLabelFile(sequenceId: string): SequenceLabelFile {
  for (const split of ["tuning", "held-out"]) {
    const path = join(import.meta.dir, "labels", split, `${sequenceId}.json`);
    if (existsSync(path)) {
      return SequenceLabelFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    }
  }
  throw new Error(`No label file found for sequence "${sequenceId}"`);
}

/** Loads the video + extracted 15 fps timeline into the Electron page in bounded chunks. */
async function loadSequenceInPage(
  page: PartnerScene["page"],
  videoPath: string,
  timelineJson: string,
): Promise<void> {
  const base64 = (await readFile(videoPath)).toString("base64");
  await page.evaluate("void (window.__clipParts = [])");
  for (let at = 0; at < base64.length; at += 1_000_000) {
    await page.evaluate(`void window.__clipParts.push("${base64.slice(at, at + 1_000_000)}")`);
  }

  await page.evaluate("void (window.__affectParts = [])");
  for (let at = 0; at < timelineJson.length; at += 500_000) {
    await page.evaluate(
      `void window.__affectParts.push(${JSON.stringify(timelineJson.slice(at, at + 500_000))})`,
    );
  }

  await page.evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(window.__clipParts.join("")), (c) => c.charCodeAt(0));
    delete window.__clipParts;
    const timeline = JSON.parse(window.__affectParts.join(""));
    delete window.__affectParts;
    window.__affectTimeline = timeline;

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
      const hold = setInterval(() => {
        if (video.duration - video.currentTime > 0.3) return;
        clearInterval(hold);
        video.pause();
        window.__clipHeldAt = Date.now();
      }, 50);
      void video.play();
      return stream;
    };

    window.overseerSyntheticAffect = () => ({
      start({ onVisual, onAcoustic }) {
        let index = 0;
        const timer = setInterval(() => {
          const nowMs = video.currentTime * 1000;
          while (index < timeline.length && timeline[index].atMs <= nowMs) {
            const entry = timeline[index++];
            if (entry.acoustic) onAcoustic(entry.acoustic);
            if (entry.visual) onVisual(entry.visual);
          }
        }, 50);
        return () => clearInterval(timer);
      },
    });
  })()`);
}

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

const FORBIDDEN_DIAGNOSTIC_TERMS = [
  "<<<affect",
  "affect>>>",
  "mouthSmileLeft",
  "browInnerUp",
  "eyes look heavy",
  "head bowed",
  "visibly crying",
  "expression flattened",
  "ownerEmbedding",
];

function auditDiagnostics(evidenceDir: string): LiveDiagnosticAudit {
  const diagDir = join(evidenceDir, "diagnostics");
  const files = existsSync(diagDir)
    ? readdirSync(diagDir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(diagDir, name))
    : [];
  // Also scan any top-level jsonl/log files inside evidenceDir.
  for (const name of readdirSync(evidenceDir)) {
    if (name.endsWith(".jsonl")) files.push(join(evidenceDir, name));
  }
  let affectEvents = 0;
  const leaked = new Set<string>();
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      if (line.includes('"camera.affect"')) affectEvents += 1;
      for (const term of FORBIDDEN_DIAGNOSTIC_TERMS) {
        if (line.includes(term)) leaked.add(term);
      }
    }
  }
  return { diagnosticsFiles: files, affectEvents, leakedTerms: [...leaked] };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? undefined : args[at + 1];
  };
  const sequenceId = value("sequence") ?? "tune-acute-distress-owner-01";
  const limit = Number(value("lane-limit-usd") ?? "2");
  const maxDurationS = Number(value("max-seconds") ?? "145");
  if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY");
  if (!process.env.OVERSEER_FIREWORKS_KEY_FILE) throw new Error("Set OVERSEER_FIREWORKS_KEY_FILE");

  const label = findLabelFile(sequenceId);
  const ledger = new SpendLedger("affect-live", limit);
  const runMinutes = Math.min(label.durationMs / 60_000, maxDurationS / 60);
  ledger.assertRoom(runMinutes * (2 * USD_PER_VOICE_MINUTE + USD_PER_CAMERA_MINUTE) + 0.15);

  const mp4Path = join(AFFECT_EVAL_DATA, "sequences", `${sequenceId}.mp4`);
  const featuresPath = join(AFFECT_EVAL_DATA, "features", `${sequenceId}.jsonl`);
  if (!existsSync(mp4Path) || !existsSync(featuresPath)) {
    throw new Error(
      `Missing footage or extracted features for ${sequenceId}. Run fetch-clips.ts and extract-features.ts first.`,
    );
  }

  const footage = prepareWebcamClip(mp4Path);
  const rawTimeline = loadExtractedTimeline(featuresPath);
  const nonOwnerWindows = label.windows.filter((w) => w.ownerGateExpected === "non_owner");
  const gatedTimeline = rawTimeline.map((entry) => {
    const isStranger = nonOwnerWindows.some((w) => entry.atMs >= w.startMs && entry.atMs < w.endMs);
    if (isStranger) {
      return {
        atMs: entry.atMs,
        acoustic: entry.acoustic,
        visual: {
          atMs: entry.atMs,
          ownerGate: { status: "non_owner", faceCount: entry.visual.ownerGate.faceCount },
          facePresent: false,
          confidence: 0,
        },
      };
    }
    return {
      atMs: entry.atMs,
      acoustic: entry.acoustic,
      visual: {
        ...entry.visual,
        ownerGate: {
          ...entry.visual.ownerGate,
          status: entry.visual.facePresent ? "matched" : "no_face",
        },
      },
    };
  });

  Object.assign(process.env, {
    OVERSEER_CAMERA: "1",
    OVERSEER_CAMERA_AFFECT: "1",
    OVERSEER_DIAGNOSTICS: "1",
    OVERSEER_OPERATOR_DRIVER: "brain",
    OVERSEER_BRAIN_MODEL: FIREWORKS_BRAIN_MODEL,
    OVERSEER_BACKGROUND_CHECKS: "0",
  });

  const joe: Words[] = [];
  const kate: Words[] = [];
  const commentaryAtMs: number[] = [];
  const instructionsAtMs: number[] = [];
  const thinkingAtMs: number[] = [];
  let startedAt = 0;

  const direct = async ({ page }: PartnerScene) => {
    startedAt = Date.now();
    await loadSequenceInPage(page, footage, JSON.stringify(gatedTimeline));
    await page.evaluate(`document.querySelector("#camera-toggle").click()`);
    await until("the affect sequence clip to start playing", 15_000, async () =>
      (await page.evaluate<boolean>("window.__clip.currentTime > 0")) ? true : undefined,
    );
    let seen = await page.evaluate<number>("window.overseerSyntheticMic.trace.length");
    let nextDialogueIdx = 0;
    const userDialogue = label.dialogueTurns
      .filter((t) => t.role === "user")
      .toSorted((a, b) => a.atMs - b.atMs);

    for (;;) {
      const poll = await page.evaluate<{
        nowMs: number;
        heldMs: number;
        seen: number;
        words: Array<Words & { type: string }>;
      }>(POLL(seen));
      seen = poll.seen;
      for (const word of poll.words) {
        if (word.type === "partner.session.output_transcript.delta" && word.text)
          joe.push({ atMs: word.atMs, text: word.text });
        else if (word.type === "session.output_transcript.delta" && word.text)
          kate.push({ atMs: word.atMs, text: word.text });
        else if (word.type === "session.commentary.appended") commentaryAtMs.push(word.atMs);
        else if (word.type === "session.instructions.appended") instructionsAtMs.push(word.atMs);
        else if (word.type === "session.thinking.appended") thinkingAtMs.push(word.atMs);
      }

      while (
        nextDialogueIdx < userDialogue.length &&
        poll.nowMs >= userDialogue[nextDialogueIdx]!.atMs
      ) {
        const turn = userDialogue[nextDialogueIdx++]!;
        console.log(`${(poll.nowMs / 1_000).toFixed(1)} s  cue user line`);
        await page.evaluate(
          `window.__partnerEvents.send(${JSON.stringify(
            JSON.stringify({
              type: "session.commentary.append",
              content: `[note] Say this naturally in your own words: "${turn.text}"`,
            }),
          )})`,
        );
      }

      if (poll.nowMs >= maxDurationS * 1_000 || poll.heldMs > 12_000) break;
      await Bun.sleep(200);
    }
  };

  let evidence: string;
  let report: Record<string, unknown>;
  try {
    ({ evidence, report } = await placeCall(
      [
        "--partner",
        join(import.meta.dir, "scenes/desk-joe.md"),
        "--partner-voice",
        "vesper",
        "--partner-name",
        "Joe",
        ...(args.includes("--no-build") ? ["--no-build"] : []),
      ],
      direct,
    ));
  } finally {
    if (startedAt) {
      const spoken = (Date.now() - startedAt) / 60_000;
      const run = `affect-live-${sequenceId}`;
      ledger.record({
        run,
        model: "gpt-live-1.1",
        calls: 2,
        usd: spoken * 2 * USD_PER_VOICE_MINUTE,
        estimated: true,
      });
      ledger.record({
        run,
        model: "deepseek-v4p1-flash-1214-ultrafast",
        calls: 1,
        usd: spoken * USD_PER_CAMERA_MINUTE,
        estimated: true,
      });
    }
  }

  const diagAudit = auditDiagnostics(evidence);
  const kateText = kate
    .map((w) => w.text)
    .join("")
    .trim();
  const joeText = joe
    .map((w) => w.text)
    .join("")
    .trim();
  const leakedMetaSpeech =
    /\b(mood detection|facial metric|blendshape|perclos|camera detected)\b/iu.test(kateText);

  const summary = {
    sequenceId,
    evidence,
    commentaryAtMs,
    instructionsAtMs,
    thinkingAtMs,
    diagAudit,
    leakedMetaSpeech,
    kateTranscript: kateText,
    joeTranscript: joeText,
    error: report.error ?? null,
  };
  await writeFile(join(evidence, "affect-live.json"), `${JSON.stringify(summary, null, 2)}\n`);

  console.log(`\n=== Affect Live Call Summary (${sequenceId}) ===`);
  console.log(`Evidence folder: ${evidence}`);
  console.log(
    `Commentary events (direct_inquire): ${commentaryAtMs.length} at ${commentaryAtMs.map((t) => `${(t / 1000).toFixed(1)}s`).join(", ") || "none"}`,
  );
  console.log(`Diagnostics files audited: ${diagAudit.diagnosticsFiles.length}`);
  console.log(`Affect diagnostic events logged: ${diagAudit.affectEvents}`);
  console.log(
    `Leaked diagnostic terms: ${diagAudit.leakedTerms.length === 0 ? "NONE (clean)" : diagAudit.leakedTerms.join(", ")}`,
  );
  console.log(
    `Kate announced mood/camera metrics: ${leakedMetaSpeech ? "YES (FAIL)" : "NO (clean)"}`,
  );
  if (diagAudit.leakedTerms.length > 0 || leakedMetaSpeech || report.error) {
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
