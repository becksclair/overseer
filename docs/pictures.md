# Picture Studio

In **Settings → Pictures**, choose separate providers for creations and edits, a quality level and a default creation size per provider. OpenAI starts with Overseer's existing key. Set a separate picture key there if needed. Google needs a Gemini API key with access to the selected model. OpenAI may require organization verification.

The daemon saves provider keys and revisioned preferences in a private file beside the ledger. Only the authenticated settings interface accepts keys. Reads return key status. A chat request can change defaults through `picture_settings` or override one run through `create_picture` or `edit_pictures`. The current model IDs live in [picture-provider.ts](../apps/control/src/picture-provider.ts). The tools also accept an exact model ID.

The [portable plugin](../apps/control/plugins/picture-studio) ships guides for creation, portraits, batches and provider choice. The daemon owns the tools so they can use session attachments, phone transfers, existing credentials and the original chat asset path without passing large base64 images to the agent. The guides are also available directly through `picture_settings`.

## Files and jobs

Use `files` for independent edits and `references` for extra inputs shared by each render. A reference can be a chat attachment, a previous result, a phone file, a local path or a download URL. Put an earlier result first in `files` to continue editing it. Each variant is a new file.

The daemon returns a job ID immediately. It edits up to three files concurrently with the same prompt and references. Originals above 24 MP share one processing slot across jobs to keep memory available for calls. Each picture or failure appears in chat as it arrives. The final receipt lists them in input order. Completion starts one app event turn and reaches a running call immediately. The reply uses normal app notifications. Use `picture_settings` with the job ID and `open: [1, 3]` to inspect previews before deciding which to retry, share or save. The completion turn prefers the conversation leg that holds the job and file references, even after a message on another device. A retry launched during this turn names the earlier job in its own receipt. Resetting that conversation stops unfinished work.

After a daemon restart the job recovers saved files. An interrupted provider request can already have cost money. The job reports it as interrupted and continues with any files it hadn't started.

## Retouching photos

Save general preferences in **Settings → Pictures → Your retouching style** or ask in chat for a lasting change. The retouch guide reads `settings.retouchStyle` and updates it with `defaults.retouchStyle`. One-off instructions stay with the job. The portrait guide prefers OpenAI even with a Google editing default. An explicit provider choice takes priority. For different edits per person, `picture_settings` with `identify_owner` compares a photo to the existing shared profile in memory. The result gives a face number from the left, or no match. Use a separate edit for each treatment. Other detected face boxes are excluded from both the blend and its colour samples.

For today's photos, find the camera originals by capture time in the owner's time zone and look at the folders. Edits appear in chat without changing the gallery. If the owner asks to save as part of the edit, set `save_to_gallery: true` on `edit_pictures`. The phone gets each successful copy as it finishes.

For a later save, use `picture_settings` with `recent: true` to find the job, then pass `job` and `save_to_gallery: [1, 3]` or `save_to_gallery: "all"`. Numbers follow input order. The daemon sends groups of ten and records the phone's receipt for each item. Check for failures and unconfirmed saves. To lighten a single result first, pass its file reference to a new edit.

Exposure, white balance, noise reduction, straightening and cropping work locally. An unmasked model edit redraws the whole frame, using the photo's shape by default. It can change a face or lose detail. The receipt gives the actual dimensions and flags any reduction from the original or the requested size.

For a regional edit provide a rectangle, a mask image the size of the upright corrected picture, or `mask: {"faces":"all"}`. Use `mask: {"faces":[1,3]}` for the first and third faces from the left. Each selected face costs a separate render. The model sees the region with surrounding context in the crop's shape, at the provider's largest size unless overridden. GPT Image 2.6 gets the intact crop and a separate [markup overlay](https://developers.openai.com/api/docs/guides/image-generation#guide-an-edit-with-markup) outlining the target. Nano Banana gets the crop and a black and white mask. Both are asked for opaque regional edits. A transparent patch fails that item before saving, and the batch continues. The compositor samples colour differences along the boundary, smooths them across the mask and feathers inward on a full-resolution copy. Outside the mask the adjusted pixels are untouched until JPEG encoding. A redraw can still misalign edges.

Created art and transparent results use PNG. Camera JPEGs get a new name based on the original and a quality 95 JPEG. The daemon reapplies the camera's EXIF, XMP, IPTC and ICC records, corrects the orientation and pixel dimensions and refreshes the embedded preview where it fits. The gallery uses the original date taken when available. Aligned edits keep the Ultra HDR gain map. Cropping and straightening transform the map too. A full redraw, an unreadable map or a HEIC decoder that drops the map produces an SDR copy and a note in the receipt. Standard JPEG motion photos keep the original video unchanged. If it cannot be recovered, the receipt identifies the copy as a still and the motion flag is removed.

HEIC inputs use the system decoder (`sips` on macOS, `heif-dec` on Linux). The gallery gets HEIC if the system encoder (`sips` or `heif-enc`) can reproduce the dimensions and metadata of the edited JPEG on a round trip. Otherwise the gallery gets the JPEG and the receipt says so. Chat uses a WebP preview when smaller. Opening, sharing with apps and desktop downloads use the full-size JPEG or PNG.

Face checks use YuNet and the [existing SFace model](admin-recognition.md) in memory. Only warnings go into receipts. The provisional cosine threshold of 0.60 was chosen using [a public-domain couple portrait](<https://commons.wikimedia.org/wiki/File:Couple_outdoors_(4).jpg>). Same-person scores ranged from 0.87 to 0.99 across mirroring, exposure and JPEG tests. The two subjects compared against each other scored −0.02. This small calibration cannot establish accuracy on other subjects or model redraws. A faces edit fails before saving if YuNet can no longer find a face in its original region. Changes in likeness, missing SFace and uncertain comparisons produce warnings. Likeness never grants authority.

## Checking the gallery workflow

Run `bun --no-env-file scripts/picture-gallery-eval.ts --rehearse` on a Linux lab host. The isolated daemon uses a simulated chat model, phone and image transports. Three typed requests exercise showing the camera photos without saving, keeping numbers 1 and 3, then editing and saving directly. A screenshot, a received image and yesterday’s photo remain outside the selection.

To evaluate the configured chat model, run `OVERSEER_VOICE_PURPOSE="Check camera photo selection and gallery saves" bun --no-env-file scripts/picture-gallery-eval.ts --live` with the lab's model and credentials configured. Only chat uses a real model. Check the printed replies against the cards and phone receipts, including whether the owner heard that the first batch was unsaved and could be saved in whole or in part.

## Comparing providers

Run from the repository root. The offline rehearsal exercises the same flow with generated PNG stand-ins and makes no requests.

```sh
bun --no-env-file scripts/picture-comparison.ts rehearse
```

The following runs cost money. Use the project's existing test allowance and supply the relevant keys in the environment. The comparison uses `OPENAI_API_KEY` and `GEMINI_API_KEY`. It generates one synthetic portrait and seven results per provider. The retouch, mask and three batch frames use automatic quality at 1K. The separate face edit uses one face on a 12 MP enlargement, which tests compositing at that size without adding optical detail. Creation uses low quality. Compare both people, the edge of the moon edit, the exact poster lettering and the consistency of the three differently exposed frames.

Append a JPEG path to `rehearse` or `compare` to replace the first synthetic retouch with a face edit of that picture. This uses one render per detected face per provider. Open `compare.html` in the private temporary directory printed by the script to see the original and both edits side by side. The ledger holds estimates. The provider bills the actual calls.

To recheck only the three OpenAI regional edits, reuse `openai-source.png` and `input-12MP.jpg` from an earlier comparison. Only `OPENAI_API_KEY` is needed. The ledger estimate is $0.25 per detected portrait face plus $0.50 for the single-face and moon edits. The script prints dimensions, notes and available likeness scores for each result. Substitute `rehearse` for `openai-masks` for an offline run with the same files.

```sh
OVERSEER_VOICE_PURPOSE="Verify regional edits and face preservation" bun --no-env-file scripts/picture-comparison.ts openai-masks portrait.jpg /path/to/earlier-comparison
OVERSEER_VOICE_PURPOSE="Compare portrait likeness, masks, text and batch consistency" bun scripts/picture-comparison.ts compare
OVERSEER_VOICE_PURPOSE="Verify Nano Banana 3 at 8K" bun scripts/picture-comparison.ts google-8k
OVERSEER_VOICE_PURPOSE="Verify Sunburst at maximum quality and size" bun scripts/picture-comparison.ts openai-max
```

The last two commands each generate a single poster using only that provider's key. [OpenAI's guide](https://developers.openai.com/api/docs/guides/image-generation) specifies a maximum of 8,294,400 pixels and 3,840 per edge. [Google's guide](https://aistudio.google.com/docs/image-generation) lists the dimensions for each aspect ratio. An 8K landscape poster at 16:9 is 10,880 × 6,120. Google uses thinking effort for quality.
