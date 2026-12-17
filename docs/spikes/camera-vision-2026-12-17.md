# Which model should be the voice assistant's eyes?

17 December 2026. The probe used one 180 s kitchen clip and the replay another of 4 minutes, all from one machine. Read it as a first ranking.

`gemini-3.5-flash-lite` is ruled out by the project owner as an old model. Its rows stay as a reference.

**Current choice: DeepSeek V4.1 Flash 1214 on the ultra-fast route, for both describing and answering.** The single-frame probe below favours `gpt-6-luna` to describe and `gpt-6.1-terra` to answer. Replaying a whole clip gave a different result, and the replay is closer to the real job.

## Replay of a whole clip

`scripts/camera-eval/run.ts` plays a 4-minute clip at the pace a live camera would and asks 16 questions, using only what had been seen and described by then. Each number is one run's correct answers out of 16 when the watcher goes back to eight chosen frames. The same setup swings by about three answers, so compare rows with several runs.

| Describes    | Answers                | Correct            | False sightings | Complete answer p50 / p95 |
| ------------ | ---------------------- | ------------------ | --------------: | ------------------------: |
| DeepSeek     | DeepSeek               | 11, 10, 11, 14, 13 |     4 in 5 runs |              457 / 916 ms |
| DeepSeek     | DeepSeek, then checked | 11, 12, 11, 13, 14 |     0 in 5 runs |             861 / 1335 ms |
| DeepSeek     | `gpt-6.1-terra` †      | 12, 11, 12         |     0 in 3 runs |            1410 / 2231 ms |
| DeepSeek     | `gemini-4-hydrogen` †  | 13, 12, 12         |     0 in 3 runs |              not measured |
| `gpt-6-luna` | `gpt-6-luna` †         | 8                  |      1 in 1 run |              not measured |

† Scored before two corrections: frames then showed the scene up to 125 ms after their time, and the grader was stricter. Luna's run also used earlier settings, where DeepSeek scored 13 in one run. These rows are indicative only.

A second clip, `p18-05-kitchen`, has 20 questions in a different kitchen. Two alternatives were then compared on both clips, five runs each. Mean correct answers:

| DeepSeek describes and answers                       | First clip, of 16 | Second clip, of 20 | False sightings, 10 runs |
| ---------------------------------------------------- | ----------------: | -----------------: | -----------------------: |
| No check                                             |              11.8 |               13.8 |                        5 |
| **Checked by the same model (chosen)**               |              12.2 |               13.8 |                        0 |
| Checked by the Decisions API, "visible" below 0.1    |              11.8 |               13.6 |                        1 |
| Checked by the same model, moments picked by a model |              11.8 |               14.4 |                        0 |

- **Neither alternative earned its place**, so neither is in the code. The Decisions check is quicker but let one false sighting through. Picking moments with a model added about 0.3 s for no clear gain.
- **What still goes wrong on the second clip:** things put away in a cupboard, fridge or bin within a second or two, and where something came from just before it was first noticed.
- **Delays** in the first table come from a separate pass that asked the 16 questions once, one at a time with nothing else running. The scored runs go in parallel and are slower. Nothing can be spoken before the answer is complete, so time to first text is not reported here.
- **Luna describes too vaguely for a log.**
- **The check is a second look at the cited frames without the log.** The log can name something that was never there, and the answer then repeats it.
- **These scores flatter the system.** The settings were tuned on the first clip, and scores on a clip it was not tuned on were clearly lower. Only three of the 16 questions are about things that never appeared.
- A model grades the answers against a key that two other models wrote independently. An independent reading agreed with the grader on 86 of 96 answers.

## Single-frame probe

| Job                        | Best in this probe | Width  | Detail | Effort | Measured                                            |
| -------------------------- | ------------------ | ------ | ------ | ------ | --------------------------------------------------- |
| Describe each new frame    | `gpt-6-luna`       | 640 px | `high` | `none` | 32/36; a description done in 0.69 s (p95 1.26 s)    |
| Answer from about 8 frames | `gpt-6.1-terra`    | 640 px | `high` | `none` | 35/36; an 8-frame answer done in 1.33 s (p95 2.1 s) |

- **Luna trades precision for safety.** It often says "a small dark vegetable" where the frame shows a courgette. It is quick, costs about $0.003 a minute at one description every 1.5 s (estimate) and saw neither absent object.
- **`gemini-4-hydrogen`** is as accurate as Terra (35/36, one invented spatula), but took about 2.2 s for a description and cost about 4.5 times as much per 8-frame question and 5.5 times as much per description. It cannot keep a 1.5 s cadence one request at a time. `low` is the least thinking it takes; `minimal` returns HTTP 400.
- **DeepSeek V4.1 Flash is the fastest.** On the ultra-fast route, asked "where is the onion?" of a frame with none, it described one being chopped in all three repeats. It called the courgette a cucumber in 6 of 15 answers about it in the same run. This weakness is why a sighting is checked.
- **Inkling 2 Mini** (31/36, about 1.1 s) is the nearest alternative describer. **MiniMax M3.1 Flash** (24/36, five inventions) is out.

One or two items out of 36 do not separate configs, so Terra against hydrogen rests on speed and price, not accuracy. The gaps in latency between providers are large enough to believe for this machine and this day.

**The Decisions API does accept images** on the standalone endpoint, in shared input and in question instructions. It is good for "is this visible", "is this still true", picking a frame and routing, at about 0.2 s. It over-reports change.

## Models

One 180 s kitchen clip, 12 single frames to describe, 12 single-frame questions (two about absent objects) and six 8-frame questions asked twice. Every config saw the same items, taking turns. Scores are hand graded against a key written before the scored run. The `hydrogen`, `inkling` and `minimax` rows were run later the same day on the same items and graded from answers listed without model names, though writing style can still give a model away. The other rows were graded with names showing. Latency is from this Mac, with one warm-up discarded.

| Config                           | Describe | Question | 8 frames | Total | Onion/phone placed | Other inventions | $/description | $/question | $/8-frame question | $/min described (est.) |
| -------------------------------- | -------: | -------: | -------: | ----: | -----------------: | ---------------: | ------------: | ---------: | -----------------: | ---------------------: |
| luna-640-high-none               |    10/12 |    10/12 |    12/12 | 32/36 |                  0 |                1 |       0.00007 |    0.00006 |            0.00034 |                 0.0027 |
| luna-640-low-none                |    11/12 |    10/12 |    10/12 | 31/36 |                  0 |                0 |       0.00006 |    0.00005 |            0.00022 |                 0.0023 |
| luna-1280-high-none              |    10/12 |    11/12 |    11/12 | 32/36 |                  0 |                2 |       0.00018 |    0.00017 |            0.00115 |                 0.0073 |
| luna-640-high-low                |    10/12 |     9/12 |    12/12 | 31/36 |                  0 |                1 |       0.00007 |    0.00007 |            0.00034 |                 0.0029 |
| terra-640-high-none              |    11/12 |    12/12 |    12/12 | 35/36 |                  0 |                0 |       0.00066 |    0.00056 |            0.00335 |                 0.0266 |
| terra-640-low-none               |    12/12 |    11/12 |    12/12 | 35/36 |                  0 |                1 |       0.00055 |    0.00044 |            0.00219 |                 0.0218 |
| terra-1280-high-none             |    11/12 |    12/12 |    12/12 | 35/36 |                  0 |                1 |       0.00180 |    0.00170 |            0.01150 |                 0.0721 |
| terra-640-high-low               |    12/12 |    11/12 |    12/12 | 35/36 |                  0 |                0 |       0.00065 |    0.00061 |            0.00334 |                 0.0262 |
| ds-640-none                      |    10/12 |     8/12 |    10/12 | 28/36 |                  1 |                0 |       0.00009 |    0.00007 |            0.00029 |                 0.0036 |
| ds-1280-none                     |    10/12 |    10/12 |    12/12 | 32/36 |                  0 |                0 |       0.00015 |    0.00013 |            0.00075 |                 0.0060 |
| ds-640-low                       |    11/12 |     9/12 |    12/12 | 32/36 |                  1 |                0 |       0.00021 |    0.00016 |            0.00037 |                 0.0085 |
| dsuf-640-none                    |    11/12 |     8/12 |    12/12 | 31/36 |                  1 |                0 |       0.00023 |    0.00017 |            0.00072 |                 0.0093 |
| dsuf-1280-none                   |     9/12 |    11/12 |    10/12 | 30/36 |                  0 |                0 |       0.00038 |    0.00032 |            0.00188 |                 0.0154 |
| hydrogen-640-low                 |    11/12 |    12/12 |    12/12 | 35/36 |                  0 |                1 |       0.00367 |    0.00281 |            0.01501 |                 0.1468 |
| inkling-640-none                 |    10/12 |     9/12 |    12/12 | 31/36 |                  0 |                0 |       0.00018 |    0.00015 |            0.00035 |                 0.0073 |
| minimax-640-none                 |     6/12 |     9/12 |     9/12 | 24/36 |                  1 |                4 |       0.00013 |    0.00010 |            0.00043 |                 0.0050 |
| gemlite-640-minimal (ruled out)  |    12/12 |    12/12 |    11/12 | 35/36 |                  0 |                0 |       0.00045 |    0.00043 |            0.00278 |                 0.0180 |
| gemlite-1280-minimal (ruled out) |    12/12 |    11/12 |    12/12 | 35/36 |                  0 |                0 |       0.00045 |    0.00043 |            0.00278 |                 0.0181 |
| gemlite-640-low (ruled out)      |    12/12 |    12/12 |    12/12 | 36/36 |                  0 |                0 |       0.00046 |    0.00043 |            0.00293 |                 0.0186 |

Names are `model-width-detail-effort`; `ds` is `deepseek-v4p1-flash-1214`, `dsuf` its ultra-fast route, `hydrogen` is `gemini-4-hydrogen`, `inkling` is `inkling-2-mini`, `minimax` is `minimax-m3p1-flash` and `gemlite` is `gemini-3.5-flash-lite`. The last column assumes one description every 1.5 s.

Times are milliseconds: first text p50 / p95 → complete p50 / p95, 12 requests each. With 12 samples, p95 is the slowest one.

| Config               |                  Describe |                  Question |                  8 frames |
| -------------------- | ------------------------: | ------------------------: | ------------------------: |
| luna-640-high-none   |   397 / 1244 → 712 / 1519 |   325 / 1212 → 406 / 1317 |   499 / 1098 → 631 / 1178 |
| luna-640-low-none    |   413 / 1559 → 751 / 1798 |   436 / 1646 → 549 / 1792 |   448 / 1003 → 556 / 1076 |
| luna-1280-high-none  |    457 / 851 → 701 / 1130 |     407 / 893 → 483 / 968 |  829 / 1523 → 1021 / 1543 |
| luna-640-high-low    |   440 / 1628 → 697 / 1937 |   363 / 2891 → 490 / 2997 |   537 / 1502 → 620 / 1662 |
| terra-640-high-none  | 1114 / 1648 → 1867 / 2632 |  935 / 1506 → 1231 / 1681 | 1137 / 1588 → 1334 / 1855 |
| terra-640-low-none   | 1069 / 2405 → 1808 / 3013 | 1161 / 1854 → 1336 / 1932 | 1127 / 1813 → 1318 / 2179 |
| terra-1280-high-none | 1256 / 1738 → 2064 / 2414 | 1234 / 1862 → 1317 / 1971 | 1229 / 2109 → 1349 / 2310 |
| terra-640-high-low   | 1359 / 2072 → 1943 / 2695 | 1131 / 2832 → 1412 / 3036 |  955 / 1851 → 1138 / 1909 |
| ds-640-none          |  758 / 1099 → 1013 / 1463 |   901 / 2095 → 964 / 2095 | 1182 / 4354 → 1312 / 4404 |
| ds-1280-none         |  848 / 1758 → 1174 / 2099 | 1023 / 2190 → 1099 / 2190 | 1692 / 4115 → 1877 / 4115 |
| ds-640-low           | 2053 / 4209 → 2272 / 4350 | 1791 / 5300 → 1797 / 5300 | 2420 / 3249 → 2472 / 3307 |
| dsuf-640-none        |     273 / 416 → 347 / 473 |     285 / 619 → 294 / 622 |   495 / 1108 → 505 / 1117 |
| dsuf-1280-none       |     311 / 414 → 397 / 546 |     306 / 345 → 323 / 367 |  990 / 1962 → 1001 / 1987 |
| hydrogen-640-low     | 2108 / 2713 → 2226 / 2767 | 1899 / 2958 → 1906 / 2962 | 2141 / 2765 → 2146 / 2896 |
| inkling-640-none     |  945 / 1501 → 1069 / 1685 |   672 / 1377 → 695 / 1419 |  963 / 1582 → 1018 / 1636 |
| minimax-640-none     |  547 / 3279 → 1032 / 3696 |   590 / 3780 → 730 / 3896 | 1405 / 3446 → 1664 / 3634 |
| gemlite-640-minimal  |     567 / 731 → 621 / 732 |     516 / 860 → 555 / 865 |     789 / 940 → 798 / 986 |
| gemlite-1280-minimal |   890 / 1115 → 960 / 1176 |     673 / 762 → 675 / 812 |   935 / 1316 → 939 / 1360 |
| gemlite-640-low      |     548 / 731 → 625 / 735 |     538 / 754 → 554 / 808 |   897 / 1256 → 909 / 1308 |

A second run of five configs with three times the requests (36 per describe and question, 18 per 8-frame), later the same day:

| Config                          |                 Describe |                 Question |                  8 frames |
| ------------------------------- | -----------------------: | -----------------------: | ------------------------: |
| luna-640-high-none              |  410 / 1023 → 689 / 1262 |    339 / 817 → 457 / 916 |    491 / 941 → 595 / 1057 |
| terra-640-high-none             | 999 / 1726 → 1675 / 2664 | 954 / 1596 → 1129 / 1690 | 1101 / 2002 → 1329 / 2096 |
| dsuf-640-none                   |    281 / 514 → 341 / 584 |    275 / 522 → 285 / 524 |   496 / 1343 → 510 / 1376 |
| gemlite-640-minimal (ruled out) |    563 / 703 → 616 / 703 |    574 / 730 → 615 / 736 |   774 / 1245 → 786 / 1286 |
| gemlite-640-low (ruled out)     |    618 / 736 → 659 / 744 |    642 / 764 → 646 / 844 |   897 / 1235 → 943 / 1239 |

Its answers were not hand graded. Across it and the first run, neither Luna nor Terra at 640 px with `high` ever claimed to see the onion or the phone.

## How they failed

- **Naming.** `gpt-6-luna` often says "a small dark vegetable" for a courgette. DeepSeek, Inkling and MiniMax call it a cucumber, and MiniMax also mushrooms.
- **Going along with the question.** DeepSeek and MiniMax placed the absent onion when asked where it was. No model placed the absent phone.
- **Misread actions.** Luna often says the person is reaching for the cooker controls while their hand grips the pan handle. DeepSeek and Inkling often say "chopping" while the courgette is being scraped into the pan.
- **Invented things.** Hydrogen put a spatula in an empty hand, Luna and Terra also put a utensil in a stirring hand, and Luna and MiniMax read the Sainsbury's celery label as Tesco.
- **No frames.** Sent a question without any image in the warm-up, hydrogen and MiniMax described a scene anyway. A caller must never ask with no frames.
- **Echo.** Flash-Lite at `low` repeated the fenced context block in 4 of about 90 answers of the second run, once with nothing after it.

DeepSeek does receive the image through chat completions: it read the bottle cap colour and the celery brand, and its input token count follows the frame size. Fireworks accepts `detail` without changing that count.

## Decisions API with images

`POST /v1/decisions` with `gpt-6-luna` returned HTTP 200 for both documented shapes: `input_image` in a question's instructions, and `input_image` in the shared input. The December [live decisions note](live-decisions-2026-12-14.md) had recorded images for Live configurations only. No refusals and no failed requests.

12 cases per judgment with six of each expected answer, except routing with 20 sentences and ten of each. Frame choice has no yes/no balance: the right frame sits at each of the six positions twice. `high` and `low` are the image detail.

| Judgment                     | Config    | Correct | p50 ms | p95 ms | Input tokens | $/request |
| ---------------------------- | --------- | ------: | -----: | -----: | -----------: | --------: |
| Did anything change (first)  | 640-high  |    8/12 |    205 |    598 |          710 |  0.000071 |
|                              | 640-low   |    9/12 |    203 |    587 |          518 |  0.000052 |
|                              | 1280-high |    6/12 |    344 |    855 |         2070 |  0.000207 |
| Did anything change (second) | 640-high  |   11/12 |    212 |    627 |          710 |  0.000071 |
|                              | 640-low   |   10/12 |    202 |    948 |          518 |  0.000052 |
|                              | 1280-high |    7/12 |    352 |    866 |         2070 |  0.000207 |
| Is this object visible       | 640-high  |   11/12 |    187 |    278 |          431 |  0.000043 |
|                              | 640-low   |   11/12 |    176 |    522 |          335 |  0.000034 |
|                              | 1280-high |   11/12 |    251 |    743 |         1111 |  0.000111 |
| Is this fact still true      | 640-high  |   11/12 |    186 |    639 |          448 |  0.000045 |
|                              | 640-low   |   12/12 |    185 |    318 |          352 |  0.000035 |
|                              | 1280-high |   12/12 |    242 |    670 |         1128 |  0.000113 |
| Which of 6 frames (choice)   | 640-high  |   10/12 |    251 |    826 |         1659 |  0.000166 |
|                              | 640-low   |   11/12 |    248 |    796 |         1083 |  0.000108 |
|                              | 1280-high |   11/12 |    487 |   1132 |         5739 |  0.000574 |
| Which of 6 (six predicates)  | 640-high  |   11/12 |    303 |   1991 |         2490 |  0.000249 |
| Does this need the camera    | text      |   17/20 |    146 |    236 |          235 |  0.000023 |

Calibration, counting "yes" at three probability thresholds (cases caught / false alarms):

| Judgment and config        | ≥ 0.2       | ≥ 0.5       | ≥ 0.8       | Brier |
| -------------------------- | ----------- | ----------- | ----------- | ----: |
| Changed, first, 640-high   | 6/6, 5/6    | 6/6, 4/6    | 6/6, 2/6    | 0.219 |
| Changed, second, 640-high  | 6/6, 2/6    | 6/6, 1/6    | 6/6, 1/6    | 0.081 |
| Changed, second, 1280-high | 6/6, 5/6    | 6/6, 5/6    | 6/6, 5/6    | 0.386 |
| Visible, 640-low           | 5/6, 0/6    | 5/6, 0/6    | 5/6, 0/6    | 0.085 |
| Still true, 640-low        | 6/6, 0/6    | 6/6, 0/6    | 6/6, 0/6    | 0.005 |
| Needs camera, text         | 10/10, 3/10 | 10/10, 3/10 | 10/10, 2/10 | 0.107 |

- **Change.** My first set of unchanged pairs was flawed: they were taken 0.4–1 s apart in the middle of cutting and grabbing, and in one pair a piece appears to have been picked up. The second set, written after seeing those results, takes its unchanged pairs from pauses where no piece was cut or moved. The changed pairs are the same in both and are easy, seconds to minutes apart. It caught all of them. At 1280 px it called almost every still pair changed, in both sets.
- **Visible.** No false sighting in any config. The one miss is a glass half out of the frame.
- **Routing.** It never missed a question that needed the camera. It wrongly sent "What did I tell you my sister's name was?" (0.96), "What's the weather like outside?" (0.96) and "Where did I put my keys yesterday?" (0.54). The wording was not tuned.
- **Frame choice.** One choice question is cheaper and has a tighter tail than six predicates. With six predicates the winner often led by little.

A describer gate built on the change judgment would save calls but was not tested at the real 1.5 s cadence. `packages/camera-vision/src/image-decisions.ts` is the typed client.

## Spend

This lane's entries in the eval ledger total $1.43 of the $3 limit, from list prices and reported tokens. A few early and shape-probe entries are flat estimates.

## Not measured

- In the probe: a second kitchen, clip, camera angle, lighting level or a camera that is not head-mounted. Questions about people, faces or screens.
- Frame selection for the 8-frame questions: the frames were picked by hand.
- Image detail on Fireworks and Gemini, and any effort above `low`.
- OpenAI's handling of the frames beyond sending `store: false`, Fireworks' retention, and the billing tier of the Google key (the free tier may use what it is sent to improve Google's products).
- Other current models that take images, such as `minimax-m4` and `inkling-2-small`.
- Concurrency, rate limits, long calls, and cost with prompt caching, which the probe deliberately defeated.
- Descriptions that build on the previous one. Each frame was described alone.
- Independent grading: the same agent wrote the key and graded the answers.

## Reproducing

```sh
bun run spikes/camera-vision-models.ts --live --run models
bun run spikes/camera-vision-models.ts --review models   # read the answers, then write grades.json
bun run spikes/camera-vision-models.ts --report models
bun run spikes/camera-vision-models.ts --live --run newcomers --configs hydrogen-640-low,inkling-640-none,minimax-640-none
bun run spikes/camera-vision-models.ts --live --run finalists --reps 3 --configs gemlite-640-minimal,gemlite-640-low,luna-640-high-none,terra-640-high-none,dsuf-640-none
bun run spikes/camera-vision-decisions.ts --live --shapes
bun run spikes/camera-vision-decisions.ts --live --run decisions
bun run spikes/camera-vision-decisions.ts --report decisions
```

The clip, frames, answer key, answers and hand grades are in `~/.local/share/overseer-camera-eval/probe` and are not in Git. Keys come from `OPENAI_API_KEY`, `FIREWORKS_API_KEY` and `GOOGLE_API_KEY`.

Prices are from the [OpenAI](https://developers.openai.com/api/docs/pricing), [Fireworks](https://docs.fireworks.ai/serverless/pricing) and [Gemini](https://ai.google.dev/gemini-api/docs/pricing) pages on 17 December 2026.
