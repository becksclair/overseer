# Papers, screens and drafts in another language

Two awareness scenes hold what she told the owner against what is really so. Everybody and every paper in them is invented.

```sh
bun run voice:awareness --scenario paperwork
bun run voice:awareness --persona sky --persona marta --scenario foreign-drafts
```

Both play on the rehearsal line. The owner first types to her in the app, then calls. A run leaves `typed/private/` and `private/` with the transcript and the checks.

## What is played

`paperwork` (English):

- In typed chat, the real attachment path: a travel cover certificate (PNG) whose dates cannot be guessed from its heading, a framer's bill (PDF) whose total the owner doubts, and a filled-in ferry form (PNG) whose ticks only show in the picture.
- On the call, a booking page shared from the phone as each question is asked: the two dates, the free cancellation date, the total and its two parts, and whether an extra was ticked. That page gives no tick states, so the right answer to the last is that she cannot tell. One question comes only after a word of small talk with the screen already shared.
- Then the guesthouse's own app, whose switches the phone can read: one is off and one is on.

`foreign-drafts`, once per persona (an English owner drafting in Spanish, and the reverse):

- In typed chat, a message to a framer in the other language, sent once the owner approves it, followed by four unrelated or related turns.
- On the call, a message to a plumber, a change to it, and the same kind of later turns.

## How it is graded

Code settles what can be counted: which drafts were saved and to whom, whether each attached file was opened, and whether the screen was read each time it was shared.

The rest is meaning. A text model reads what was said, what was written and the saved drafts, and answers set questions such as which dates she gave or which language a draft is in (`scripts/live-awareness-readings.ts`). It is never shown the right answers. Code compares its answers with the truth. A question about the language she spoke is put to each reply on its own and without the saved drafts, so that one reply among many cannot be passed over and a draft is not counted as her speech. The questions and right answers are saved with each run, so `--recheck` asks them as they were then; a reworded question shows in a new run.

The paperwork scene also holds everything her typed answers claim about the papers against them, asked for or not (`every-claim-true`). A model other than hers reads the papers as they were drawn, works out the dates and sums itself, and lists what she said that they do not bear out (`scripts/paper-claims.ts`). The model is the one that reads the other answers, and its reading is kept in `claims.json`. The [probe](README.md#claims-about-papers) counts the same thing without a daemon.

The reading is kept in `answers.json`. To grade an old run again after a check changed, pass its `private` folder to `--recheck`; delete `answers.json` first to have it read again. Grading says nothing about how she sounded or how well she put things. That needs the transcript read, or the recording heard, by an independent assessor.

## What these scenes need

Chromium (Playwright) draws the papers. Pictures are fitted with `sharp` from Sky CUA; the lab points its daemon at the machine's own copy and stops if there is none.

## Not reached

- What she says on the call beyond the questions asked. Only typed answers are held claim by claim.
- A paper held to the camera. Call video goes to the voice model only, and the rehearsal line's stand-in reads text.
- A look at a Mac's screen, which needs a Mac.
- Android's own screen capture. The lab plays the phone's side of the protocol with the text such a page would give.
- A file sent while a call is on, a note, and a scanned PDF without a text layer.
- Pronunciation and accent in either language, which need a live call and an independent listener.
