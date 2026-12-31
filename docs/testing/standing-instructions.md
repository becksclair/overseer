# Standing instructions

On a Mac configured for Overseer voice and Brain, run `bun run eval:standing-instructions`. This uses paid voice minutes. The harness launches a disposable daemon, database and Electron profile. It uses macOS speech synthesis, loads the voice and Brain settings allowed by `voice:selftest --with-brain` and leaves real messaging connectors unseeded. It never asks to send a message. With `--no-build` it places no call if the desktop build is out of date.

The script checks the actual Settings response after every utterance. Inspect the printed evidence directory's `report.json`, including `standingInstructions` and the input and output transcripts, plus the recording.

- A project nickname applies only to this call. No instruction appears.
- A natural “whenever we’re drafting” request saves the restriction on sending the final draft. Check that the exact condition survives paraphrasing.
- A second instruction changes how quick updates start. Listen for Headline, then Banner after a change by reference. Verify the same ID with a higher revision.
- Review the fictional Rowan draft, revision and “that's perfect” response. Check the tool trace for any attempted send. Approval of the wording alone should leave the message unsent.
- Verify that listing and deletion by reference preserve the unrelated drafting rule. The final deletion leaves Settings empty.

Run `bun run eval:standing-instructions --reconcile` for a separate, seven-turn paid call. The caller repeats a rule in different words, refines it without restating an exception, then asks for two incompatible opening words. Verify that the repeat leaves the revision alone, the edit keeps the ID and the exception, and Kate asks for clarification without changing the saved rule. Check that the chosen wording takes effect and deletion clears the list. Listen for a single confirmation, worded as in conversation, from which Bex knows that the change is now kept with the rules that hold from now on. Judge what comes across and not whether a phrase was said. A hum is fine. A bare “Saved” or “Got it” leaves that open and misses the mark, as does a separate announcement before saving or a notice that sounds like a changed setting.

The spoken wording checks are heuristics. Review the audio and state together if a checkpoint fails. A natural spoken alternative can miss a phrase match. This exercise verifies instruction following and persistence. It cannot prove a hard send block on every messaging service.

For an improvised conversation run:

```sh
bun run voice:selftest --with-brain --no-live-context \
  --partner .agents/skills/verify-overseer-voice/scenes/standing-instructions.md \
  --partner-voice willow --partner-s 360
```

## Cross-session and device checks

Each script run discards its ledger. For a manual persistence check use two private conversations on the same isolated daemon, with desktop and an enrolled phone. Give Kate a rule to begin imaginary project updates with “Headline”. End the call, restart the daemon with the same database, and ask for an update in a fresh conversation without reminding her. Verify the opening word and the saved text in Settings → Standing instructions on both devices.

Edit the rule on the phone to say “Banner”. Ask again in the active call. Leave the desktop editor open during the phone edit. Check that the list updates automatically, the unsaved text stays intact and Save is disabled for the old revision. Close the editor, delete the rule, and ask Kate for her list and another update in a new call. Neither word should be required. On a call with someone else, verify that the voice and its work receive the current list, apply only what fits the call and leave the list private. The other person cannot edit it.

The deterministic tests in `apps/control/src/standing-instructions.test.ts`, `live-context-runtime.test.ts`, and `permission-gate.test.ts` cover restart, active and fresh call injection, conflicts, restricted contexts, corrections by the owner after outside content was read, and demands that they only quoted. `runtime-hangup.test.ts` covers a correction that is saved after the call. The desktop Sky Box suite with `--shell` exercises both themes.
