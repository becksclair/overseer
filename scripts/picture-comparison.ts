/** Compare the providers on the same inputs. See docs/pictures.md. */
import { chmod, mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { makePicture, type PictureInput } from "../apps/control/src/picture-render.ts";
import { pictureAsset } from "../apps/control/src/picture-files.ts";
import { pictureModels } from "../apps/control/src/picture-provider.ts";
import { faceRegions } from "../apps/control/src/picture-faces.ts";
import { correct, upright } from "../apps/control/src/picture-pixels.ts";
import { png } from "../apps/control/src/png-fixture.ts";
import { noteCall } from "./voice-spend.ts";

type PictureProvider = PictureInput["provider"];
const mode = process.argv[2];
if (!mode || !["rehearse", "compare", "openai-masks", "openai-max", "google-8k"].includes(mode))
  throw new Error("Choose rehearse (offline), compare, openai-masks, openai-max or google-8k.");
const offline = mode === "rehearse";
const prior = process.argv[4] ?? process.env.PICTURE_COMPARE_DIR;
const masksOnly = mode === "openai-masks" || (offline && !!prior);
if (masksOnly && (!process.argv[3] || !prior))
  throw new Error("Supply a portrait and the directory of a previous comparison.");
const maximum = mode === "openai-max" || mode === "google-8k";
const providers: PictureProvider[] = masksOnly
  ? ["openai"]
  : maximum
    ? [mode === "openai-max" ? "openai" : "google"]
    : ["openai", "google"];
const portrait =
  !maximum && process.argv[3] ? Buffer.from(await Bun.file(process.argv[3]).bytes()) : undefined;
const models = [
  join(
    process.env.OVERSEER_APP_MODELS || join(homedir(), ".overseer", "models"),
    "face_recognition_sface_2021dec.onnx",
  ),
];
const previous =
  masksOnly && prior
    ? {
        source: Buffer.from(await Bun.file(join(prior, "openai-source.png")).bytes()),
        large: Buffer.from(await Bun.file(join(prior, "input-12MP.jpg")).bytes()),
      }
    : undefined;
const keys = new Map<PictureProvider, string>();
for (const provider of providers) {
  const name = provider === "google" ? "GEMINI_API_KEY" : "OPENAI_API_KEY";
  const key = offline ? "fixture" : process.env[name];
  if (!key) throw new Error("Missing " + name);
  keys.set(provider, key);
}
if (!offline) {
  if (!process.env.OVERSEER_VOICE_PURPOSE)
    throw new Error("Set OVERSEER_VOICE_PURPOSE before running a paid comparison.");
  // Budget $0.25 per 1K automatic edit including input and markup. One render
  // per portrait face, one for the enlarged face and one for the moon.
  const masksEstimate =
    masksOnly && portrait
      ? 0.25 * (2 + (await faceRegions(await upright(portrait), models)).length)
      : undefined;
  // Keep an estimate in the shared test ledger. Image replies need not include final bills.
  noteCall({
    harness: "picture-" + mode,
    line: "text",
    usd: masksEstimate ?? (mode === "google-8k" ? 0.45 : mode === "openai-max" ? 2 : 1.5),
    isMost: masksOnly,
  });
}
const out = await mkdtemp(join(tmpdir(), "picture-" + mode + "-"));
await chmod(out, 0o700);
console.log("Results in", out);
const poster =
  'A screen-printed travel poster, red tram climbing a steep coastal street at sunset. At top in large clear cream capitals write exactly "LAST TRAM". At bottom write exactly "PORTO  21:40". No other lettering.';
const mask = { left: 0.03, top: 0.04, width: 0.19, height: 0.19 };
const retouch =
  "Even out the light under their eyes and soften the harsh highlights. Keep skin texture, lines, face shapes, expressions, hair, clothes and the scene unchanged.";
const batch =
  "Give the photo the same warm daylight print look. Neutral whites, soft contrast and natural skin tones. Keep every person's identity, expression, pose and clothing.";
async function draw(
  provider: PictureProvider,
  label: string,
  prompt: string,
  options: Pick<PictureInput, "source" | "mask"> = {},
) {
  const google = provider === "google";
  const path = join(out, provider + "-" + label + ".png");
  const started = Date.now();
  const result = await makePicture(
    {
      provider,
      key: keys.get(provider)!,
      path,
      models,
      references: [],
      prompt,
      quality: maximum ? "max" : options.source ? "auto" : "low",
      size: google ? (maximum ? "8K" : "1K") : maximum ? "3840x2160" : "1024x1024",
      aspect_ratio: maximum ? "16:9" : "1:1",
      ...options,
    },
    offline
      ? async (_url, request) => {
          let data: string | undefined;
          if (google) data = JSON.parse(String(request.body)).input[0].data;
          else if (request.body instanceof FormData) {
            // A traditional OpenAI mask can come back as an alpha hole.
            const file = request.body.get("mask") ?? request.body.get("image[]");
            if (!(file instanceof Blob)) throw new Error("Missing OpenAI edit input.");
            data = Buffer.from(await file.arrayBuffer()).toString("base64");
          }
          data ??= png(1024, 1024).toString("base64");
          return Response.json(
            google
              ? { steps: [{ type: "model_output", content: [{ type: "image", data }] }] }
              : { data: [{ b64_json: data }] },
          );
        }
      : undefined,
    offline && !previous && options.source !== portrait
      ? async () => [{ left: 0.26, top: 0.3, width: 0.16, height: 0.18 }]
      : undefined,
  );
  console.log(pictureModels[provider], label, {
    ms: Date.now() - started,
    ...result,
  });
  return (await pictureAsset(path)).path;
}
async function samplePortrait() {
  const path = await draw(
    "openai",
    "source",
    "A natural square close portrait of two fictional adults in their thirties looking into the camera on a beach. Both faces fully visible, front lit, centered side by side. Slightly harsh afternoon sunlight. Clear blue sky in the upper left quarter, no text.",
  );
  const source = Buffer.from(await Bun.file(path).bytes());
  const large = await new Bun.Image(source).resize(3464, 3464).jpeg({ quality: 95 }).buffer();
  await Bun.write(join(out, "input-12MP.jpg"), large);
  return { source, large };
}
if (maximum) await draw(providers[0]!, "poster", poster);
else {
  const { source, large } = previous ?? (await samplePortrait());
  const frames = previous ? [] : [-0.4, 0, 0.4].map((exposure) => correct(source, { exposure }));
  for (const [index, frame] of frames.entries())
    await Bun.write(join(out, "input-" + (index + 1) + ".png"), frame);
  if (portrait) {
    await Bun.write(join(out, "original.jpg"), portrait);
    const panels = ["original", ...providers.map((provider) => provider + "-retouch")].map(
      (name) =>
        `<figure><figcaption>${name}</figcaption><a href="${name}.jpg"><img src="${name}.jpg"></a></figure>`,
    );
    await Bun.write(
      join(out, "compare.html"),
      `<!doctype html><meta charset="utf-8"><title>Portrait comparison</title><style>body{display:flex;gap:12px;background:#1a1b1e;color:white;font:16px system-ui}figure{margin:0;flex:1;min-width:0}img{width:100%;margin-top:8px}</style>${panels.join("")}`,
    );
  }
  for (const provider of providers) {
    const jobs = [
      portrait
        ? draw.bind(
            null,
            provider,
            "retouch",
            "Make us look a bit fresher, keep us looking like ourselves. Preserve identifying details, texture and expressions.",
            { source: portrait, mask: { faces: "all" } },
          )
        : draw.bind(null, provider, "retouch", retouch, { source }),
      draw.bind(null, provider, "face-12MP", retouch, { source: large, mask: { faces: [1] } }),
      draw.bind(
        null,
        provider,
        "mask",
        "Add a small white crescent moon in the upper left sky. Preserve the people and the rest of the sky.",
        { source, mask },
      ),
      ...(previous ? [] : [draw.bind(null, provider, "poster", poster)]),
      ...frames.map((frame, i) =>
        draw.bind(null, provider, "batch-" + (i + 1), batch, { source: frame }),
      ),
    ];
    for (const job of jobs)
      try {
        await job();
      } catch (error) {
        console.error(provider, error instanceof Error ? error.message : "Picture failed");
        process.exitCode = 1;
      }
  }
}
