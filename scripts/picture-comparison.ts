/** Compare the providers on identical synthetic inputs. See docs/pictures.md. */
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { makePicture, type PictureInput } from "../apps/control/src/picture-render.ts";
import { pictureModels } from "../apps/control/src/picture-provider.ts";
import { correct } from "../apps/control/src/picture-pixels.ts";
import { png } from "../apps/control/src/png-fixture.ts";
import { noteCall } from "./voice-spend.ts";

type PictureProvider = PictureInput["provider"];
const mode = process.argv[2];
if (!mode || !["rehearse", "compare", "openai-max", "google-8k"].includes(mode))
  throw new Error("Choose rehearse (offline), compare, openai-max or google-8k.");
const offline = mode === "rehearse";
const maximum = mode === "openai-max" || mode === "google-8k";
const providers: PictureProvider[] = maximum
  ? [mode === "openai-max" ? "openai" : "google"]
  : ["openai", "google"];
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
  // Keep an estimate in the shared test ledger. Image replies need not include final bills.
  noteCall({
    harness: "picture-" + mode,
    line: "text",
    usd: mode === "google-8k" ? 0.45 : mode === "openai-max" ? 2 : 1,
  });
}
const out = await mkdtemp(join(tmpdir(), "picture-" + mode + "-"));
console.log("Results in", out);
const models = [
  join(
    process.env.OVERSEER_APP_MODELS || join(homedir(), ".overseer", "models"),
    "face_recognition_sface_2021dec.onnx",
  ),
];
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
      quality: maximum ? "max" : "low",
      size: google ? (maximum ? "8K" : "1K") : maximum ? "3840x2160" : "1024x1024",
      aspect_ratio: maximum ? "16:9" : "1:1",
      ...options,
    },
    offline
      ? async () => {
          const data = (options.source ?? png(1024, 1024)).toString("base64");
          return Response.json(
            google
              ? { steps: [{ type: "model_output", content: [{ type: "image", data }] }] }
              : { data: [{ b64_json: data }] },
          );
        }
      : undefined,
  );
  console.log(pictureModels[provider], label, { ms: Date.now() - started, ...result });
  return path;
}
if (maximum) await draw(providers[0]!, "poster", poster);
else {
  const path = await draw(
    "openai",
    "source",
    "A natural square close portrait of two fictional adults in their thirties looking into the camera on a beach. Both faces fully visible, front lit, centered side by side. Slightly harsh afternoon sunlight. Clear blue sky in the upper left quarter, no text.",
  );
  const source = Buffer.from(await Bun.file(path).arrayBuffer());
  const frames = [-0.4, 0, 0.4].map((exposure) => correct(source, { exposure }));
  for (const [index, frame] of frames.entries())
    await Bun.write(join(out, "input-" + (index + 1) + ".png"), frame);
  for (const provider of providers) {
    const jobs = [
      draw.bind(null, provider, "retouch", retouch, { source }),
      draw.bind(
        null,
        provider,
        "mask",
        "Add a small white crescent moon in the upper left sky. Preserve the people and the rest of the sky.",
        { source, mask },
      ),
      draw.bind(null, provider, "poster", poster),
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
