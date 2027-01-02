# Picture Studio

In **Settings → Pictures**, choose separate providers for creations and edits, a quality level and a default size per provider. OpenAI starts with Overseer's existing key. Set a separate picture key there if needed. Google needs a Gemini API key with access to the selected model. OpenAI may require organization verification.

The daemon saves provider keys and revisioned preferences in a private file beside the ledger. Only the authenticated settings interface accepts keys. Reads return key status. A chat request can change defaults through `picture_settings` or override one run through `create_picture` or `edit_pictures`. The current model IDs live in [picture-provider.ts](../apps/control/src/picture-provider.ts). The tools also accept an exact model ID.

The [portable plugin](../apps/control/plugins/picture-studio) ships guides for creation, portraits, batches and provider choice. The daemon owns the tools so they can use session attachments, phone transfers, existing credentials and the original chat asset path without passing large base64 images to the agent. The guides are also available directly through `picture_settings`.

## Files and jobs

Use `files` for independent edits and `references` for extra inputs to each render. A reference can be a chat attachment, a previous result, a phone file, a local path or a download URL. Put an earlier result first in `files` to continue editing it. Each variant gets its own PNG. Chat uses a separate WebP thumbnail when smaller. Open, save and share use the original PNG.

The daemon returns a job ID immediately. Each job renders one item at a time in a separate worker, using the same prompt and references throughout. This gives per-item progress and keeps the conversation responsive without waiting for a provider's deferred batch queue. The receipt records each success or error in input order. After a restart a saved result is recovered. If a render was interrupted before saving, the job reports that gap and proceeds to the next item without repeating a potentially billable call.

Exposure, white balance, noise reduction, straightening and cropping work locally. For a regional edit the model sees the upright base and a fitted mask. The compositor estimates a channel offset outside the mask and feathers inward on the full-resolution copy. Pixels outside the region stay identical to the adjusted base. A redraw can still misalign edges. An unmasked model edit uses the provider's output resolution.

Face checks use YuNet and the [existing SFace model](admin-recognition.md) in memory. Only warnings go into receipts. The provisional cosine threshold of 0.60 was chosen using [a public-domain couple portrait](<https://commons.wikimedia.org/wiki/File:Couple_outdoors_(4).jpg>). Same-person scores ranged from 0.87 to 0.99 across mirroring, exposure and JPEG tests. The two subjects compared against each other scored −0.02. This small calibration cannot establish accuracy on other subjects or model redraws. Missing models, changed face counts and uncertain matches produce warnings. The check never grants authority or blocks delivery.

## Comparing providers

Run from the repository root. The offline rehearsal exercises the same flow with generated PNG stand-ins and makes no requests.

```sh
bun --no-env-file scripts/picture-comparison.ts rehearse
```

The following runs cost money. Use the project's existing test allowance and supply the relevant keys in the environment. The comparison uses `OPENAI_API_KEY` and `GEMINI_API_KEY`. It generates one synthetic portrait, then six low-cost pictures per provider using that same source. Compare both people, the edge of the moon edit, the exact poster lettering and the consistency of three differently exposed frames. The script prints the temporary output directory, elapsed times, sizes and face results. The ledger holds estimates, not provider invoices.

```sh
OVERSEER_VOICE_PURPOSE="Compare portrait likeness, masks, text and batch consistency" bun scripts/picture-comparison.ts compare
OVERSEER_VOICE_PURPOSE="Verify Nano Banana 3 at 8K" bun scripts/picture-comparison.ts google-8k
OVERSEER_VOICE_PURPOSE="Verify Sunburst at maximum quality and size" bun scripts/picture-comparison.ts openai-max
```

The last two commands each generate a single poster using only that provider's key. [OpenAI's guide](https://developers.openai.com/api/docs/guides/image-generation) specifies a maximum of 8,294,400 pixels and 3,840 per edge. [Google's guide](https://aistudio.google.com/docs/image-generation) lists the dimensions for each aspect ratio. An 8K landscape poster at 16:9 is 10,880 × 6,120. Google uses thinking effort for quality.
