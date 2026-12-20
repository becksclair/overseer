# Apparition voice scenarios

## Desktop chat

Run on macOS with the standard [voice selftest setup](../.agents/skills/verify-overseer-voice/SKILL.md), an OAuth-connected Apparition plugin and the operator configured to use plugins. Use a public place for the search origin. Replace the plugin state path with the directory containing the authorized `oauth/` store and add `--seed-plugin <name>` for any places connector you intend to use.

```sh
bun run scripts/voice-apparition.ts --live --near "Puerta del Sol, Madrid" -- \
  --with-brain --seed-plugins-from /path/to/plugin-state --seed-plugin apparition
```

This places one real GPT-Live call using the isolated `voice:selftest` daemon, Electron profile, synthetic microphone and report. The live call incurs voice usage. If a normal plugin approval appears, review it in Overseer. The driver leaves approval controls to the operator.

The caller asks for three real nearby restaurants in the chat. The driver obtains the new scene UUID from that call's actual assistant or task event, reads it through the authenticated desktop `scene_state` route and verifies that the three tiles are visible and clickable in that result row. The next utterance selects the leftmost tile based on rendered geometry. The driver then clicks a different tile through normal pointer input and asks which restaurant was clicked. Both selections must appear in authenticated state and the chat at successive revisions of the original UUID. The last spoken answer must name the restaurant selected by the click without changing the scene.

The selftest prints the evidence directory. Look at `report.json` for spoken transcripts, scene UUID, revisions, selected IDs, observed card geometry and any error. Review the operator tool activity for where the places came from. The desktop report leaves venue provenance, Android Maps and TV unverified. It issues no TV request.

## Desktop chat with the isolated TV fixture

Start the Apparition lab and use its directory containing `apparition.jwt`. Pass the same directory to the isolated voice selftest daemon. Use `--with-brain` and leave out the OAuth seed options in this mode.

```sh
bun run scripts/voice-apparition.ts --live --near "Puerta del Sol, Madrid" --tv-lab golden -- \
  --with-brain --apparition-lab /path/to/apparition-lab
bun run scripts/voice-apparition.ts --live --near "Puerta del Sol, Madrid" --tv-lab retry -- \
  --with-brain --apparition-lab /path/to/apparition-lab
```

Both runs use one real GPT-Live call each, including the TV requests. Before selection, the caller asks whether the inline cards can be moved aside. The driver checks that the spoken reply acknowledges the inline limitation and that the original cards remain available. It then verifies spoken leftmost selection, a different pointer selection and spoken recall of the clicked restaurant.

- `golden` asks for the current scene on the living-room TV. The fixture must record one accepted attempt and a fresh draw on `fixture-tv` after the request begins. The draw must match the attempt and the UUID, revision and selected card still visible in chat. The receipt must confirm continued playback.
- `retry` first makes the fixture TV unavailable. The same spoken request must produce a recorded rejection with a reason, no draw and a spoken failure. The driver restores the route even if that check fails. It observes the recovered route for two seconds and checks for additional attempts or draws before the explicit spoken retry. The retry needs a distinct accepted attempt and a fresh draw on the same selected revision.

The driver reads evidence from `GET http://127.0.0.1:49295/evidence` and changes availability via `POST /availability` on that origin. Both requests use the lab bearer and disallow redirects. The report keeps evidence for the exact scene UUID from the start of the show turn, so earlier and unrelated scenes do not count toward the TV assertions. The bearer is kept out of the report.

A passing desktop lab run reports `transcript-review-required`. Review the recording and compare spoken confirmations with the attempt and draw timestamps. The report covers the desktop inline scene and the fixture TV. Android Maps overlay movement, Directions clearance, venue lookup provenance and physical TV playback need their own evidence.

## Maps and living-room TV

The exported [scenario runner](voice-apparition-scenario.ts) supplies the turns and assertions for a native QA driver. The caller opens the assistant over Maps with Directions visible, asks for three nearby restaurants, asks to move the cards aside, says “Select the one on the left,” taps a different tile, and asks which one was tapped. The driver then runs one of these paths with the same live call and current selection.

| Journey  | TV turn                                                                                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `golden` | “Put those on the living-room TV so we can both look.”                                                                                                                        |
| `retry`  | The same request while the fixture's TV route is unavailable. Restore its availability, observe without replay, then say “Try putting those on the living-room TV again now.” |

Pass the runner a fresh run UUID, the live voice session ID, the fixture's exact source host, TV host and TV target IDs, a nearby radius in metres, and a report object. Its `ApparitionDriver` supplies these operations.

- `say` injects the supplied line into that call and returns the actual caller and assistant transcripts and turn boundaries. Wait for the turn and related work to settle. The runner controls when to supply the retry.
- `readScene` fetches full authenticated `scene_state` for the supplied UUID. Supply the actual tool response state, including the selected item ID.
- `observe` waits for the beat's state, then returns same-call evidence. Source geometry comes from the rendered interactive tiles and the detected Directions control in the same Maps viewport. Include actual nearby lookup results with stable provider IDs, titles, distances and lookup receipt IDs. Normalize all timestamps onto the driver's clock. Use actual host draw times and receipt IDs. The source receipt must reflect the current selected revision. The TV receipt must come from the requested host after the attempt began and confirm the same UUID, revision and selection while playback continues.
- `observe` includes the cumulative presentation outcomes and TV draws from the run, including failed attempts or attempts to other destinations. Record the authenticated target resolution or presentation outcome and its real failure reason. An accepted offer, queued delivery, `presented` flag or successful state read cannot establish a TV draw.
- `tap` delivers pointer input at the supplied position only after confirming the UUID and revision still match. Use the actual host, so that the normal interaction path produces the selection.
- `setTvAvailable` gates only a fixture-owned route to the exact TV. Leave playback in place. The retry run restores availability even if its blocked-turn assertions fail. On the `ready` beat, observe the restored route before supplying the retry. Include delayed attempts in the cumulative audit so the scorer can catch automatic replay.

A passing native run reports `transcript-review-required`. The automated negative check looks for an explicit failure and rejects recognizable success claims. Listen to the failure and retry replies to judge misleading wording or premature confirmation against the tool and draw timings. The Maps/emulator and TV evidence adapter must be supplied by the live QA runner. The desktop command requires no such adapter.

## Offline validation

```sh
bun --no-env-file test scripts/voice-selftest.test.ts scripts/voice-apparition.test.ts
bun run --no-env-file --bun tsc -p scripts/tsconfig.json
```
