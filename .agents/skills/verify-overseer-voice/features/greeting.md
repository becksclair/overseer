# Call start and greeting

When a call connects, the assistant greets the user briefly before they speak.

## Sub-features

- A short spoken greeting in the persona's voice.
- No list of capabilities and no stock "how can I help".

## How to get to it (user POV)

Press Start voice. The greeting plays as soon as the call connects.

## Driving it with voice-selftest

Any run exercises it: `bun run voice:selftest --say "Hello."`. Read `opening` in `report.json`.
It should hold exactly one `Voice` entry of a sentence or two.

## Gotchas

- A resumed session is welcomed back instead of greeted afresh.
- The greeting is asked for through the Live session's initial input; its wording is the
  model's, and the API does not guarantee one.
- Only OpenAI calls greet. Gemini calls do not yet.
