# Voice providers

A voice provider runs the live conversation: it hears the caller, speaks as the selected persona and
asks Overseer to do work. OpenAI GPT-Live is the only one today.

Brain, history, tools, approvals, personas and delivery work the same for every provider. Audio and
connection handling stay with the provider, because each service works differently. Do not add a
common transport layer.

## Where a provider plugs in

| Area                      | What a provider supplies                                                                  | Where                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Identity                  | Its name in `VOICE_PROVIDERS`. Clients, settings and stored sessions validate against it. | [`packages/protocol/src/index.ts`](../../packages/protocol/src/index.ts)                   |
| Call setup                | Its member of `livePersonaConfigurationSchema`: what a client needs to start a call       | [`packages/protocol/src/index.ts`](../../packages/protocol/src/index.ts)                   |
| Voices                    | A pattern in `PERSONA_VOICE_PATTERNS` and a voice in each `persona.json`                  | [`packages/personas`](../../packages/personas/src/index.ts)                                |
| Provider package          | The connection, turn assembly and instructions, like `provider-openai`                    | [`packages/provider-openai`](../../packages/provider-openai/src/index.ts)                  |
| Daemon                    | Call creation, credentials and tool requests, like the `openAiRealtime` option            | [`apps/control/src/runtime.ts`](../../apps/control/src/runtime.ts)                         |
| Desktop, Android and iPad | Microphone, playback and the start and end of a call                                      | [`apps/desktop/src`](../../apps/desktop/src), [`apps/android/src`](../../apps/android/src) |

Adding a name to `VOICE_PROVIDERS` makes typecheck report the persona and settings code that needs
it. Media code in the clients and native apps is OpenAI-specific and needs its own branch for the new
provider. A choice of provider in settings also has to be added when there is a second one.

The ledger also checks provider names. Add a migration that rebuilds `sessions` and
`deletion_operations` with the new name in their `provider` constraint, or saving the first session
fails.

Before shipping a provider, check these on every client:

- Requests reach Brain once, and the result is spoken once.
- Standing instructions apply to a call in progress.
- The conversation survives a dropped connection.
- Interrupting, muting and hanging up work, and the microphone is released.
- Transcripts, usage and cost are recorded.
- Phone-call restrictions still apply, or the provider is not offered for phone calls.
