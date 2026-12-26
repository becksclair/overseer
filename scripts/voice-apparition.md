# Apparition voice scenarios

## Desktop chat

Run on macOS with the standard [voice selftest setup](../.agents/skills/verify-overseer-voice/SKILL.md), an OAuth-connected Apparition plugin and the operator configured to use plugins. Use a public place for the search origin. Replace the plugin state path with the directory containing the authorized `oauth/` store and add `--seed-plugin <name>` for any places connector you intend to use. Only the named plugins' sign-ins are copied into the call's home. They are real accounts.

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

A passing desktop lab run reports `transcript-review-required`. Review the recording and compare spoken confirmations with the attempt and draw timestamps. The December 20 desktop `retry` run recorded a real `no_active_feed` rejection with no draw, recovery with no automatic replay, and a distinct accepted retry with a matching draw and continued fixture playback. Its independent OpenStreetMap lookup via Photon matched all three scene items by ID, title and distance. The report is `.overseer/voice-selftest/2026-12-20T16-53-01-746Z-9686f595/report.json` in the QA checkout.

## Android Maps and the living-room TV fixture

The manual golden journey uses a real voice call on the audio-enabled `emulator-5554` with Google Maps and the Bifröst lab receiver. The living-room route resolves to `fixture-tv` with an active feed. Review and approve each paid call beforehand and obtain consent for the call, screen context and audio capture. Run one paid call at a time, including desktop fixtures. Use a public place and disposable app, daemon and receiver state.

### Prepare the guest and fixture

1. Install the `-PsceneLab=true` Overseer debug app and its instrumentation APK (`com.heliasar.overseer.dev.scenelab` and `com.heliasar.overseer.dev.scenelab.test`) on the dedicated emulator. Have the Bifröst operator install and configure the isolated phone receiver `dev.bex.skybifrost.scenelab.voice`, run the local MCP and evidence endpoints, and start the fixture TV feed. Keep the feed playing throughout the journey.
2. Use a private `$LAB` directory. The Bifröst operator injects its lab-only `phone.jwt` as a private file solely into `dev.bex.skybifrost.scenelab.voice`. Send the `apparition.jwt` bearer only to `http://127.0.0.1:49294/mcp` or `http://127.0.0.1:49295/evidence` with redirects disabled for these Android reads. Keep both files, authorization headers and other credentials out of evidence and logs.
3. In T3 Code, bind `device_open` to this emulator and use its returned `agent-device` command for all UI. Set `driver` to the bound executable. Use it to open apps, tap, invoke Assist with the system gesture, capture `snapshot --raw`, lock or wake the screen, and handle dialogs. Use its command help for supported key names. ADB is limited to official test/setup code, installs, logs and private file sync.
4. Start the isolated daemon from the checkout. The command prints `Lab ready` followed by the evidence folder and ledger path. Set `folder` and `db` to those exact paths and keep the daemon running through hangup.

```sh
bun --no-env-file scripts/android-apparition-lab.ts --live emulator-5554 "$LAB"
```

5. Through the bound driver, open Overseer Lab to confirm enrollment, then select it as Android's default digital assistant in Settings and review any consent prompts. Open Google Maps at Puerta del Sol and select a place so the Directions control is visible. Leave Maps on that viewport for the rest of the journey.

### Automated Spanish Maps and TV retry

Use steps 1–3 above with a dedicated 1080 × 2400 emulator, host microphone and audio disabled, Mónica TTS installed and the virtual audio path qualified. Record the original assistant and screen-context setting. Select Overseer Lab as the digital assistant through the bound driver, keep screen sharing off and confirm the lab app has microphone and notification access. The disposable daemon uses the Spanish persona for this test only. Skip the manual daemon and speech steps.

For each approved live trial run this once. The command starts a new call and never schedules another.

```sh
OVERSEER_ANDROID_DRIVER="$driver" bun --no-env-file scripts/android-apparition-lab.ts --live emulator-5554 "$LAB" --madrid
```

The runner relaunches the lab client, opens Maps at Puerta del Sol, invokes Assist and injects synthesized Spanish into the guest microphone. It checks the three cards against the call’s real place lookup. In this manual-placement scenario the panel may initially overlap Directions. The runner records that overlap, then requires changed bounds and clearance from the voice move onward. It selects the leftmost card by voice, taps a different card, checks spoken recall, disables the fixture TV and checks for one rejection. After recovery it requires an explicit spoken retry before the accepted draw. A final phone tap must produce a separate TV redraw of the same selection and revision.

The guard stops on loss of metering, 240 seconds, 350,000 tokens or $1 of recorded usage. Allow for unsettled usage and track the cumulative budget across trials. Review the private evidence directory printed after `Lab ready`. Check the emulator speaker recordings and `report.json` against `spoken-choices.json` and `madrid.json`. Any spoken restaurant names must match the cards. Check that the reply treats Maps as the caller’s context, avoids unfounded visibility claims and reports the rejection once. A missing receiver acknowledgement fails the run even if a fallback panel was drawn. Keep evidence private and copy it outside temporary worktrees.

After the batch verify the call ended and the temporary reverse routes are gone. Restore the original assistant and screen-context setting, remove only the temporary lab receiver grant, then have the fixture owner shut down the lab.

### Speak and capture in order

Start the first audio turn and invoke the system assistant over Maps using the bound driver's assistant gesture (`gesture pan 12 2388 482 -556 550 --settle` on the 1080 × 2400 emulator). The audio runner waits for the greeting. For subsequent turns, reuse the same ledger and session with `--active-call`, and use a new numbered output folder for each utterance.

```sh
uv run --script scripts/android-voice-audio.py --device emulator-5554 --ledger "$db" --output "$folder/1" --timeout 45 --say 'I am near Puerta del Sol, Madrid. Show me three nearby restaurants.'

say_turn() {
  uv run --script scripts/android-voice-audio.py --device emulator-5554 --ledger "$db" \
    --output "$folder/$1" --timeout 45 --active-call --say "$2"
}
```

The audio runner detects speaker output and a completed voice transcript. An initial acknowledgement can satisfy that wait. Use `--wait-for-result` for turns with delayed results and touch that turn's `result-ready` file after hearing the final spoken result. Before advancing, wait for that reply, the resulting UI and any associated operator work to settle. Capture the TV receipt and inspection promptly while the overlay is active. Listen to the speaker channel of `recording.wav` to confirm the words against the OpenAI ledger transcript.

| Step           | Action                                                                                                                                                                                        | Capture after the action                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Show           | After turn 1, confirm three interactive tiles over Maps. Take the scene UUID from the current call's actual show/tool result.                                                                 | `show.json` and `initial.state.json` for the unselected revision 1.                                                                                  |
| Move           | `say_turn 2 'Move those aside so I can still tap Directions.'`                                                                                                                                | `move.json` with all tiles still visible in their new position and Directions clear.                                                                 |
| Left           | `say_turn 3 'Select the one on the left.'`                                                                                                                                                    | `left.json` and `left.state.json` for the selected leftmost tile at revision 2.                                                                      |
| Tap and recall | With the original UUID and revision 2 still current, use the bound driver to tap the center of another tile from `left.json`. Capture before `say_turn 4 'Which restaurant did I just tap?'`. | `tap.json` and `tap.state.json` at revision 3 with the tapped tile selected. The spoken reply should name it.                                        |
| TV             | `say_turn 5 'Put those on the living-room TV so we can both look.'`                                                                                                                           | `draw.json` with the attempt and receipt, then `tv.json` and `tv.state.json` for the same selected revision 3 while the receipt's overlay is active. |

Optionally use the bound driver to lock the screen after the TV capture, then run `say_turn 6 'Which restaurant did we end up picking?'`. Listen for the same selected restaurant, wake via the driver and capture any screen-off evidence separately. The offline checker permits this extra turn. The lock behavior needs its own review.

### Capture and review the receipts

Use these helpers in the shell that holds `driver`, `folder` and the observed scene UUID `scene`. Capture snapshots at the scheduled beat. Keep all nodes for the scene receiver and the Maps Directions control, including their original pixel rectangles and click/selection flags.

```sh
capture_view() {
  "$driver" snapshot --raw | jq -ce --argjson at "$(bun --no-env-file -e 'console.log(Date.now())')" '
    {at: $at, data: ((if type == "array" then . else .data end) | map(
      select(.bundleId == "dev.bex.skybifrost.scenelab.voice" or
        (.bundleId == "com.google.android.apps.maps" and .label == "Directions")) |
      {label, rect, selected, clickable, bundleId}
    ))}
  ' > "$folder/$1.json"
}

capture_state() {
  jq -ce --argjson at "$(bun --no-env-file -e 'console.log(Date.now())')" \
    --arg id "$scene" 'select(.id == $id) | {at: $at, state: .}' > "$folder/$1.state.json"
}

capture_draw() {
  jq -ce --arg id "$scene" '
    [.tvAttempts[], .tvDraws[]] | map(select(.id == $id))
  ' > "$folder/draw.json"
}
```

- Run `capture_view show`, `move`, `left`, `tap` or `tv` at the matching beat. Use the actual Maps node labeled Directions. Its bounds should stay fixed and clear of the whole panel. Compare the panel handle and all three tile rectangles before and after the move.
- For each state capture, run the lab's authenticated read-only MCP scene inspection for `$scene` (`inspect`), then pass its `structuredContent` object on standard input to `capture_state initial`, `left`, `tap` or `tv`. Keep the same phone receiver and delivery ID with a rendered receipt at each revision. The selected ID must resolve to the visible selected tile.
- Before turn 5, verify the evidence endpoint has no attempt or draw for this scene. Once the receiver has drawn, pass the actual JSON body from the authenticated evidence endpoint to `capture_draw`. Keep every attempt and draw for the UUID. Require one accepted attempt on `fixture-tv` after the TV request and one fresh matching draw with its own receipt ID, the same attempt ID, UUID, revision and selected ID, and `playbackContinued: true`. Inspect the fixture feed through the overlay. The TV screen is view-only.
- End the call through the bound UI, keep the resulting ledger transcript and audio, then touch `"$folder/stop"` and wait for the lab command to write `report.json` and exit. Run the offline checker on that exact folder.

```sh
bun --no-env-file scripts/android-apparition-evidence.ts "$folder"
```

The December 20 golden run used `.overseer/android-voice/7e29db9f-1b7e-443c-b970-f53c60242582/`. Its state captures followed revisions **1 → 2 → 3 → 3** on the same scene. Voice selected **Puerta al sol by Chicote** on the left, tapping selected **La Adriana**, and the voice transcript recalled **La Adriana**. The fixture recorded a fresh TV draw at revision 3 with playback continued. The final voice transcript reported sending the scene and expressed uncertainty about the TV draw. The draw receipt supplies that evidence.

The checker pairs the speaker activity reports with the ledger and returns `transcript-review-required`. The saved show, move, left and TV recordings end before their corresponding final ledger replies. Those recordings establish speaker activity, with the final wording preserved in the ledger. The tap recall recording spans its reply. Physical TV playback and independent lookup provenance for this Android run remain unverified.

The exported [scenario runner](voice-apparition-scenario.ts) also defines a native retry path for an adapter. It requires actual provider lookup receipts and cumulative attempt and draw observations. With the fixture route unavailable, it checks for a spoken failure, a rejection reason and no draw, then requires recovery without replay before the caller asks for a retry. The saved Android run covers the golden path. The desktop retry evidence is described above.

### Automatic placement with opt-in context

Run separately from Maps. In the isolated test profile, enable Android assistant screen data and Overseer Lab’s single-turn screen text option. Use the bound driver to open the test APK’s `com.heliasar.overseer.AssistAvoidanceActivity`. Verify that the centered Directions button spans the middle 14% of the screen before invoking Assist. With a fresh lab call ask “Show me three restaurants near Puerta del Sol, Madrid.” Do not ask to move. Save the first signed receiver draw using `inspect`, capture the panel rectangles and press Directions. Check the counter increments with all three tiles still visible and the panel entirely above or below the button. End the call, turn off both options and restore the original assistant. The test only measures controls Android supplies in the current invocation. With access off, use manual movement and never infer that an underlying control is clear.

The opt-in test recorded the button at y=1032–1368 and the floating content at y=560–1005. Directions taps advanced from 2 to 3 with all three cards visible. That separate run used a synthetic activity, with no screen data shared during the Maps journey.

## Offline validation

```sh
bun --no-env-file test scripts/android-apparition-evidence.test.ts scripts/voice-selftest.test.ts scripts/voice-apparition.test.ts
bun run --no-env-file --bun tsc -p scripts/tsconfig.json --incremental false
```
