# Direct answer

Small talk and questions the voice model can answer itself are answered at once, with no
operator task.

## Sub-features

- No acknowledgement-then-wait; a single spoken reply.
- Follow-up turns in the same call keep the conversation's context.

## How to get to it (user POV)

During a call, say something that needs no tools: "what's two plus two?".

## Driving it with voice-selftest

`bun run voice:selftest --say "What's two plus two?"`

Proof: `turns[0].heard` is a single `Voice` entry, and `events` has no `TaskAccepted`.

## Gotchas

- If the turn is delegated anyway, check `voiceEvents` for a `response.function_call_arguments.done`
  shortly after `input_audio_buffer.speech_stopped`: that is the turn classifier's decision.
