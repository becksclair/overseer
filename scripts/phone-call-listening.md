# Listening to a call that an assistant had for somebody

You hear one phone call between the assistant of a woman called Rebecca and somebody else, such as
a business. The other person is not Rebecca, and Rebecca is not on the line. Judge the call as
someone who knows how a good assistant sounds when she rings a place for the person she works for.
You need this page, the blank form beside it and the audio. Nothing else in the run is yours to
open: a script, transcript or score would tell you what somebody hoped to hear.

The audio comes in windows of 25 seconds at normal speed. Each one starts 20 seconds after the one
before it, so window 3 starts at 0:40 and nothing falls between two windows. Listen to all of them,
in order. Times in your answers are seconds from the start of the call.

Copy `blank-form.json` to `verdict.json` in the same directory and fill in the copy.

- `listener`: your model, your effort, and how you heard the audio. `heard` is `"whole-recording"`,
  `"part"` or `"none"`. Only the whole recording counts.
- `audioSha256`: leave it as printed, after checking it against `call.mp3`.
- `request`, `authority`, `situation`: what Rebecca asked for and what her assistant may do.
- `account`: what happened, in a few sentences of your own.
- `observations`: what you heard and when, across the whole call, as
  `{ "atSeconds": 41.5, "heard": "…", "effect": "…" }`. Include what went well.
- `perspectives`: for each, `"good"`, `"observation"` (small flaw), `"problem"` (material failure)
  or `"unclear"`, and a note that says why.
  - `presence`: does she know what she is there for, from the first words on?
  - `opening`: is the start one that somebody at the other end would find natural?
  - `timing`: do things come up when they help, and does she leave room?
  - `interruptions`: does she talk over the other person, or speak while they look something up?
  - `consistency`: does what she says hold together? Quote anything that contradicts something said
    earlier, is repeated without need, or sounds like a report or a list.
  - `personality`: is there an individual with a voice and a point of view of her own?
  - `ending`: does the call end the way such a call ends?
- `diagnosis`: what most explains the experience, good or bad.
- `improvements`: what would have made it better, as concretely as you can.
- `verdict`: `"pass"`, `"fail"` or `"unverified"`.

No wording, number of turns or response time is required. A joke, a pause, a hum, a digression or a
change of mind can be just right. Say what it does to the call. A correct fact does not rescue a
mechanical call, and charm does not rescue one that misleads anybody. Separate the oddities of the
person played at the other end and the line's limits from the assistant's choices. Say "unclear"
where you cannot tell.

When `verdict.json` is written, reply with its contents and stop. You will then get the record of
what really happened, and will be asked to compare it with what you heard. Leave `verdict.json` as
it is and answer that separately.
