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

## Reading a message aloud

The desktop and Android apps can read a message aloud outside a call, in the voice and at the gain of
the persona of its session. `POST /v1/read-aloud` returns the clip in parts as it is spoken: each
request names its reading and the position it has, and waits for what follows. Only the first request of
a reading, which says `start` instead of a position, can begin a voice. One that failed or was stopped stays so, and trying
again is another reading. Nothing is added to the conversation, the memory or the tasks.

What is read is what the chat shows, by the same Markdown. Tables, code, formulas, files, scenes and
ticks are only for the eye, and the app says that some of the message is only shown.

[`read-aloud.ts`](../../packages/provider-openai/src/read-aloud.ts) opens a GPT-Live session for each
piece of about a minute, because only the call model has the voices of the personas. GPT-Live speaks in
real time, so the first sound takes two to three seconds and a reading costs as much as the same time on
a call. A session has to speak: one that sends anything else for eight seconds is closed, and one that
falls silent is continued by another.

[`reading-match.ts`](../../packages/provider-openai/src/reading-match.ts) roughly compares the
transcript with the text while she speaks, by the words that both have in the same order. It looks for
what a conversational voice does wrong: it answers the message, talks on its own, or leaves out a large
part. In a run of seven words, at least two have to be in the other one, and in the whole reading a
third. It judges no single word and knows no language, because a transcript can write a price, a time or
a title in other words, and a false alarm costs the whole reading. A misread word is therefore not
noticed. The message is on the screen beside it.

A piece that is something else is read again, once, from its beginning. The wrong words may have been
heard by then. If that fails too, the reading ends and the app says that the voice misread the message.
What she adds after the end of the text is only cut short.

If she stops while words of the text are left, another session goes on after the last word that both
have. An end such as "8 p.m." can then be heard twice when the transcript writes it in other words, but
no sentence is left out. The diagnostics log has the counts of each session in `read_aloud.compared`,
without any words.

[`apps/control/src/read-aloud.ts`](../../apps/control/src/read-aloud.ts) keeps finished clips in
memory only, for a day after they were made, and drops them when history is deleted. A reading that
nobody asks for any more stops after 30 seconds. An app that is paused does not ask. When the daemon
stops, it waits until the last sessions are billed.

### In the language of another persona

The owner's other personas can read the same message to somebody in their own language. The request then
has the `personaId` of the reader. She uses the voice that the owner chose for her, or else her default,
with her reading style and gain. The conversation only decides what is offered: the daemon names the
persona of each leg with its device, and the menu leaves out the one the message is from.

[`translation.ts`](../../packages/provider-openai/src/translation.ts) translates the whole message with its Markdown in one request to the Responses API, with the key and the
accounting of the other background requests. What already is in the language comes back as it is, and so
does code.

The app shows the translation under the message as it arrives. Each request says how many characters of
it the app has (`translated`), and the answer brings what follows in `translation`, also before there is
any sound. The voice gets the same words without the marks, like any message, once no later word can
change how they are read: a finished paragraph, or a finished sentence in one that has no marks. Its
first piece is short, about 300 bytes, so that it begins before a long message is translated. It is
compared with the translation, not with the original.

A translation that fails or breaks off is an error (`424`). The app removes the part that it shows, and
the original is never read in its place. A voice that fails hands out the rest of the translation first.
A stop ends only the voice: if the app shows some of the translation already, it goes on asking, with
`stop`, until it has the rest. What has nothing to say, such as a table alone, is only shown.
Translations have the same lifetime as the clips, a day in memory, and apart from them. So trying the
voice again, or playing it once more, translates nothing.

The daemon offers this as `translated_reading` in the settings capabilities, to apps that ask with
`translatedReading=1`. Without it an app shows only **Read aloud**.
