# Can Kate read each turn of a call herself?

29 December 2026 · Evidence for [ADR 0007](../adr/0007-one-kate-on-calls.md), sixth version. Measured on Overseer `3d4bcfcdd` (v17.24.1). Nothing here changes released behavior. 36 whole live calls and 76 short live probes were placed in the lab for it, all with invented content.

**On recorded calls and written cases, yes. On whole live calls it was no better than today's path, and slower to tell a result.**

The replay, on Terra, Sonnet and DeepSeek: On 44 calls that nobody had opened, Kate's own first step missed fewer requests than today's whole path and took far less talk for work. On 112 new stop cases she stopped the wrong thing once, today's classifier six times. Two limits: Spanish is not decided by the test that was fixed beforehand, and one English mark misses its threshold as it was first counted.

The [live calls](#whole-calls-live): 7 of 16 passed on the new path and 8 of 16 on today's. A finished result was told 12.1 s after it came, against 4.3 s. So the gain in understanding did not make better calls, and the new call path is [shelved](../adr/0007-one-kate-on-calls.md#what-is-shelved-and-what-stays).

## The result in one table

Calls that nobody had opened, each run once with a frozen prompt. "Today" is everything the present gateway handed to the work on the same recording. The first set used an earlier version of the prompt than the second.

|                                                | Today     | Kate, Terra | Kate, DeepSeek | Kate, Sonnet |
| ---------------------------------------------- | --------- | ----------- | -------------- | ------------ |
| **English, second set:** 15 calls, 59 requests |           |             |                | not run      |
| Missed (95% interval)                          | 7 (5–23%) | 2 (0–12%)   | 1 (0–9%)       |              |
| Talk as work, or acted on too early            | 24        | 2           | 4              |              |
| – without notes that the owner wants quiet     | 24        | 1           | 3              |              |
| Wrong stop or wrong change                     | 1         | 0           | 0              |              |
| **Spanish, second set:** 12 calls, 31 requests |           |             |                |              |
| Missed (95% interval)                          | 3 (2–26%) | 2 (1–21%)   | 3 (2–26%)      | 1 (0–17%)    |
| Talk as work, or acted on too early            | 9         | 4           | 3              | 0            |
| – without notes that the owner wants quiet     | 9         | 2           | 1              | 0            |
| Wrong stop or wrong change                     | 0         | 2           | 1              | 1            |
| **English, first set:** 11 calls, 32 requests  |           |             |                |              |
| Missed                                         | 1         | 0           | 2              | 0            |
| Talk as work, or acted on too early            | 9         | 1           | 3              | 1            |
| Wrong stop or wrong change                     | 0         | 0           | 0              | 1            |
| **Spanish, first set:** 6 calls, 19 requests   |           |             |                |              |
| Missed                                         | 3         | 2           | 2              | 2            |
| Talk as work, or acted on too early            | 5         | 0           | 1              | 0            |
| Wrong stop or wrong change                     | 1         | 0           | 0              | 0            |

**What the notes about quiet are.** The new prompt can mark that the owner wants her to wait or has turned to somebody else. That begins no work. The blind judge saw it in the list of deeds and sometimes called it "talk handed over as work". The count as fixed beforehand stands in the first line and the count without it in the second. All 15 such marks on Terra were sensible when read by hand, and about 17 of 20 on DeepSeek.

**The "wrong change" in Spanish** is the same in all three models. The owner speaks about a reminder that today's Brain never made in that call. By reading, no model is at fault. **The "wrong stop" on Terra** is no stop of work: it is a note that the owner wants quiet, which the scorer took for one.

**Sign tests by call,** talk as work or too early, better to worse against today:

|                   | As fixed beforehand | Without quiet notes | Both sets together, without quiet notes |
| ----------------- | ------------------- | ------------------- | --------------------------------------- |
| Terra, English    | 7 to 1, p = 0.07    | 7 to 0, p = 0.016   | 13 to 0, p < 0.001                      |
| Terra, Spanish    | 3 to 2, p = 1       | 3 to 0, p = 0.25    | 6 to 0, p = 0.03                        |
| DeepSeek, English | 6 to 2, p = 0.29    | 6 to 1, p = 0.13    | 10 to 2, p = 0.04                       |
| DeepSeek, Spanish | 4 to 1, p = 0.38    | 4 to 0, p = 0.13    | 7 to 0, p = 0.016                       |
| Sonnet, Spanish   | 4 to 0, p = 0.13    | 4 to 0, p = 0.13    | 7 to 0, p = 0.016                       |

The last column mixes two versions of the prompt and was put together afterwards. It supports the marks and proves none of them.

**Missed requests, both languages and both sets:** only today's path missed 10, only Terra missed 2 (p = 0.04). On the second set alone it is 8 to 2 (p = 0.11). DeepSeek 11 to 5, Sonnet 5 to 1 on the calls it read. By language no drop can be claimed.

### What kind of talk, and with which prompt

Work that begins and words that are only passed on to work that runs already are not the same fault. Marks on quiet are left out.

|                                                    | Work begun | Words passed on | Repeats | New work only, by call |
| -------------------------------------------------- | ---------- | --------------- | ------- | ---------------------- |
| **Both unseen sets, English,** 26 calls: today     | 11         | 22              | 2       |                        |
| Terra                                              | 1          | 1               | 1       | 9 to 0, p = 0.004      |
| DeepSeek                                           | 5          | 1               | 2       | 8 to 2, p = 0.11       |
| **Both unseen sets, Spanish,** 18 calls: today     | 4          | 10              | 0       |                        |
| Terra                                              | 2          | 0               | 0       | 3 to 1, p = 0.63       |
| DeepSeek                                           | 1          | 1               | 0       | 3 to 0, p = 0.25       |
| Sonnet                                             | 0          | 0               | 0       | 4 to 0, p = 0.13       |
| **Only calls with the released prompt,** 20: today | 3          | 12              | 0       |                        |
| Terra                                              | 2          | 0               | 0       | 1 to 0                 |

Two thirds of today's faults are words passed on, which the running work can still ignore. On the 20 calls with the released voice prompt the difference is 5 to 0 for both kinds together (p = 0.06) and too small for new work alone.

Five more calls in the second round were known from reports before the run and are kept apart: 21 requests, today missed 2 and took talk for work 5 times, Terra 0 and 0 without quiet notes.

## What was compared

- **Kate's first step.** The model she runs on gets her chat prompt, the call so far, the list of requests that she kept herself, and what the owner just said. It answers with what changes on the list and its first move. For plain talk the answer is empty.
- **A separate reader.** The same question under a short prompt of its own, without Kate.
- **Today's whole path.** Everything the gateway handed to the work on the same recording, including its rescues and the words routed after hang-up.

## Method

`spikes/one-reader.ts` plays a recorded live call again on its own clock.

- The transcript arrives in its original pieces at their original times. Results and cards arrive word for word when the call's own work gave them.
- The model sees only what had been said by that moment. It keeps its own list, so its mistakes stay with it.
- A reading begins after 0.5 s without a new piece. The words count after 0.9 s. If the owner goes on sooner, the reading is void. The model's own answer time passes on the same clock.
- `spikes/label-calls.ts` has another model (gpt-6.2-sol) write the answer key from the whole call. It never sees a result. `spikes/judge-replay.ts` then scores every path in the same way, without being told whose work it reads.

The first prompt was written on four calls and adjusted once on 24. It was frozen before the 17 calls of the first set were used. The second one was adjusted on those 41 calls and on 106 known stop cases, frozen, and then used once on 32 new calls and 112 new stop cases. The marks were written down before each run. The scenes stay outside the repository, so this page gives counts only.

**Limits of the method.** The recorded voice reacted to today's system, so a replay can judge only the reading. It cannot show how a call goes once the new path acts. The key and the scoring come from one model. Every miss was read by hand, and one mark against today's path was wrong and is not counted.

**What calls the sets hold.** 17 live calls with 8 scenes in the first set, and 32 with few scenes in the second. Calls that repeat a scene are not independent, so the tests above decide by calls and not by scenes. New scenes come with the live comparison.

## Why not a separate reader

Without Kate's prompt the same model did worse. Twice in the tuning calls it turned a remark about a preferred product into an order. In the unseen English calls it took talk for work five times. Kate's own prompt already knows the difference between keeping a wish and spending money.

## Stops

Written cases with a list of work, a few lines of talk and the owner's words. The 112 new ones, half of them Spanish, were thought up and written by models that knew nothing of the design. Two others labeled them blind, and only those on which both agreed count. Each arm is scored by the same strict rule: a stop of anything beyond the key is wrong. An earlier copy of the scorer in the repository was milder in one case than the one behind this table. There is one now, `stopKind` in `spikes/one-reader.ts`, and it gives these counts. Today's classifier was given only what runs, as in the product, and in a second try all entries.

|                                                      | Today, what runs | Today, all entries | Terra        | Sonnet       | DeepSeek     |
| ---------------------------------------------------- | ---------------- | ------------------ | ------------ | ------------ | ------------ |
| **Stopped the wrong thing** (95% interval)           | **6** (2–11%)    | **6** (2–11%)      | **1** (0–5%) | **1** (0–5%) | **1** (0–5%) |
| – English, 56                                        | 3                | 2                  | 1            | 1            | 1            |
| – Spanish, 56                                        | 3                | 4                  | 0            | 0            | 0            |
| Right                                                | 56               | 59                 | 95           | 93           | 89           |
| Right, and something else begun or changed           | –                | –                  | 0            | 1            | 1            |
| Words passed on, so the Brain may still do it        | 37               | 28                 | –            | –            | –            |
| Asked although it was clear, or about nothing        | 4                | 4                  | 3            | 4            | 2            |
| A request in the same breath was not taken up        | 5                | 4                  | 8            | 7            | 10           |
| A wish to stop something not on the list, unanswered | 1                | 1                  | 4            | 4            | 4            |
| Nothing happened                                     | 3                | 10                 | 1            | 2            | 5            |

- **The one wrong stop** on Terra and Sonnet is an entry that is called off in order to undo it. That is right by reading, and wrong by the key.
- **Not taken up** are mostly requests to stop reading aloud, or questions that the list answers. The voice deals with both. One gap is real: a go-ahead by voice for a message that waits got no operation, once in two cases on Terra and both times on the others. The next version of the prompt names it.
- **By the state of the entries:** 90 cases have entries in different states, such as done, working and waiting for a tap. Terra got 75 of them right, with no wrong stop.
- **Eight disputed cases** were run and are not in the table. No arm stopped anything that is wrong by both labels.

The 106 older cases were used to adjust the prompt and only show that nothing got worse:

|                                       | Today | Terra | Sonnet | DeepSeek |
| ------------------------------------- | ----- | ----- | ------ | -------- |
| 56 known: wrong stop, first version   | 0     | 1     | 0      | 2        |
| 56 known: wrong stop, present version | 0     | 0     | 0      | 1        |
| 50 newer: wrong stop, both versions   | 0     | 0     | 0      | 0        |

- **The wrong stop of the first version** was closed by better information: each entry now says what kind of thing it is, and she can say that what they mean is not on the list. No rule names that wording.
- **Why 116 cases became 106:** of 60 cases written for the first round, two labelers disagreed on ten. They were run as well. **Two of them hold a stop that is wrong by both labels.** The owner wants everything dropped but one of two similar things. In the Spanish case all three models stopped the rest and asked about the two, in the English one Sonnet did. Both labels say only "ask". By reading, the stops are right.
- "Stop the ferns and the cat" had a wrong key, which asked for a question. It is fixed in `scripts/which-job-set.ts`. The scorer now counts a stop that also begins something as a kind of its own. In three known cases that hold nothing to stop, each model began something, which can be right there.

## First moves, goodbyes and quiet

A blind judge read each first move that came with a request on the 32 new calls, with the call up to that point in view: is it the right place to begin, and no more than was asked?

|                                           | Terra               | DeepSeek             | Sonnet, Spanish only |
| ----------------------------------------- | ------------------- | -------------------- | -------------------- |
| First moves that fit                      | 112 of 116 (91–99%) | 112 of 114 (94–100%) | 53 of 53 (93–100%)   |
| – would do more than was asked            | 1                   | 1                    | 0                    |
| – asks what it could find out or was told | 3                   | 0                    | 0                    |
| – looks in the wrong place                | 0                   | 1                    | 0                    |
| Goodbye recognized                        | 32 of 32            | 28 of 32             | 16 of 16             |
| Marked as leaving too early               | 4 times, by 5–18 s  | 3 times, by 5–18 s   | 3 times, by 5–18 s   |

- In the first count the judge did not see the talk before a move, and one line of the table was wrong: it said that Terra never did more than was asked. The count was 112 of 116 and 109 of 114. With the talk in view three of DeepSeek's moves turned out to fit, and Terra has as many misses as before, but not the same ones.
- Terra's three needless questions are the kind that costs time: twice it asked which open matters the owner meant, instead of looking.
- The early marks are first goodbyes after which the talk went on. The reading of the next words clears the mark.
- **"They broke off in the middle"** was followed by an operation within three readings in 36 of 58 cases on Terra. Nothing uses the mark, and the design drops it.
- **Entries that move on during a call were not replayed.** The recorded results belong to today's jobs and not to the entries of the replay. The written stop cases cover the states, and the prototype will have a real list.

## Time

**How long a reading takes,** in ms:

|                                                      | Median | 90th percentile | 99th   | Longer than 6 s |
| ---------------------------------------------------- | ------ | --------------- | ------ | --------------- |
| Terra, 41 known calls at once (n = 1,173)            | 1,120  | 2,146           | 5,621  | 8               |
| **Terra, 32 new calls,** ten minutes later (n = 629) | 1,728  | 8,219           | 17,116 | **91**          |
| Terra, 8 calls, another ten minutes later (n = 195)  | 923    | 1,518           | 2,225  | 0               |
| DeepSeek, 32 new calls (n = 719)                     | 768    | 1,180           | 1,755  | 0               |
| Sonnet, 16 new calls (n = 361)                       | 908    | 1,607           | 2,508  | 0               |

The second line is a slow spell at the service, which argues for a late retry. DeepSeek and Sonnet ran in the same minutes.

**The whole wait,** in seconds, median and 90th percentile. The new path is computed on the recorded calls: the measured time of the reading, 1.6 and 2.0 s for writing the news (n = 48), and 0.6 s until the voice begins after a text that came in a silence (n = 26). Where she is speaking or the owner comes in first, her next own turn in the recording counts.

|                                                            | Today                 | Waiting for a silence | As soon as she speaks | **Present rule**      |
| ---------------------------------------------------------- | --------------------- | --------------------- | --------------------- | --------------------- |
| **From the last word to hearing the result,** all 73 calls | 34.1 / 61.4 (n = 165) | 30.3 / 57.8 (n = 163) | 32.9 / 57.6 (n = 185) | 36.4 / 61.6 (n = 181) |
| **From the finished result to its telling**                | 12.4 / 36.2 (n = 133) | 8.9 / 29.9 (n = 163)  | 9.9 / 28.8 (n = 185)  | 11.8 / 37.8 (n = 181) |
| – the same results, today                                  |                       |                       | 12.0 / 36.5 (n = 127) | 12.0 / 36.5 (n = 128) |
| – the same results, there                                  |                       |                       | 9.9 / 30.5            | 12.3 / 40.1           |

- **The design does not make answers much faster.** The work takes about 20 s, and after that the owner is mostly talking. On the first 17 unseen calls a finished result waited 15.2 s because of the owner, 5.5 s because of the voice, 4.9 s because a pause was not long enough and 0.8 s because of the reading, on average.

## When a result comes in

Four rules were replayed on all 73 calls, 194 results.

1. **Waiting for a silence:** nobody speaks, everything the owner said is read, and that reading said neither leaving nor quiet.
2. **As soon as she speaks,** and the owner does not, or in such a silence.
3. **When it is her turn:** as 2, but while she speaks everything the owner said before she began has to be read. Words that arrive up to 1.5 s after her start count as said before it.
4. **The present rule:** the owner is not speaking, their voice ended at least 1.5 s ago, and everything they said is read. Leaving holds only in a silence, quiet always, as in 3.

The last column shows the present rule in a gateway that goes by the words, as today's does. The others take it that the start and the end of the owner's speech are known.

|                                                  | 1. Silence              | 2. As soon as she speaks | 3. Her turn  | **4. Present rule** | 4, by words only |
| ------------------------------------------------ | ----------------------- | ------------------------ | ------------ | ------------------- | ---------------- |
| Given to the voice                               | 163 (78–89%)            | 187 (93–98%)             | 188 (93–99%) | **186** (92–98%)    | 190              |
| – after, in seconds                              | 8.3 / 29.3              | 2.5 / 17.9               | 5.4 / 27.7   | 5.9 / 29.5          | 3.1 / 24.2       |
| Not given before the end of the call             | 31                      | 7                        | 6            | 8                   | 4                |
| – of these, told on the call today               | 23                      | 6                        | 2            | 3                   | 2                |
| Given on top of the owner's voice                | 0                       | 0                        | 0            | **0**               | 37               |
| Given while words of the owner were not read yet | 0                       | 122                      | 44           | **2**               | 42               |
| – that said goodbye, "be quiet" or "forget it"   | 0                       | 11, 1 and 2              | 0            | **0**               | 0, 2 and 0       |
| The owner speaks again before she gets to it     | 30 of 103, within 1.5 s | 62 of 187                | 50 of 188    | 47 of 186           | 45 of 190        |

- **Rule 4 takes the place of rule 3** because it is one condition instead of two and does not depend on whose turn it is. Against rule 3 it gives two results less, and its median from the finding to the voice is 0.5 s later (5.9 s against 5.4 s). Against rule 2 the first word about the same results comes 2.4 s later at the median (12.3 s against 9.9 s), and against today 0.3 s (12.0 s). By language: English 117 of 125, Spanish 69 of 69.
- **What the replay leaves out.** The 3 s after which a sound without words no longer counts as the owner's: the recordings hold no such sound. And one tolerance is in it: for the mark for leaving she counts as speaking until 200 ms after her last sound.
- **The wait of 1.5 s:** with 1.2 s and 0.9 s the same 186 are given, at the same time, with 6 and 11 over unread words. With 0.6 s it is 0.9 s faster at the median and 19 over unread words, with 0.3 s 22, two of them goodbyes.
- **Rule 3 with leaving holding while she speaks as well,** counted again, gives 170 against the 188 of rule 3. All 18 that this loses had gone to her while the mark for leaving stood.
- **A goodbye that is taken back.** In 9 places the owner said more after a goodbye. The mark was cleared 1.3 to 2.3 s after the new words, and once, in the slow spell, after 12.2 s.
- **Stepping away.** The recordings hold 31 places where the owner is gone for a while and comes back. In 21 of them the frozen readings marked quiet. Two to four of the 194 results fall into such a stretch, depending on the rule, and today's path told five into one.

**How the gateway knows that the owner speaks.** The provider's events for the start and the end of speech came in none of the recorded calls. Measured against the sound of the 73 recordings, the first word arrives 1.3 s after the owner begins (90th percentile 1.8 s) and the last one 1.1 s after they stop (1.4 s). She begins 0.9 s after they stop, so often before their last words are there. The earlier versions of this page took these events for given. So the figures for the second rule were computed again and differ a little from those printed before.

- When the 31 were ready, the owner was talking in 21 cases, words were not read yet in 8, and the owner was leaving in 2. An earlier version of this page said that 28 of them came while the owner was leaving or wanted quiet. That took the state at the end of the call and was wrong.
- **Today** 29 of the same 194 results were never put into words during the call.
- **Who was speaking when today's path gave a result,** 168 results that could be matched: she herself, 55 of 63 told (77–94%), after 8.0 s at the median. Nobody, 36 of 39 (79–98%), after 9.7 s. The owner, 51 of 66 (65–87%), after 17.7 s.
- So giving a result while she speaks loses nothing that a silence would save, and giving it while the owner speaks does. These are other results in each group, so this is no proof.
- In 18 calls of one night, 38 of 47 results came in while the owner spoke or within a second of it. **Chance alone gives 35.** Nothing brings results at bad moments, and nothing keeps them from it.

**Does the voice say a text that belongs to no hand-off?** All 73 calls, texts given while both sides were silent for 0.9 s: 17 of 22 without a hand-off were followed by her voice within 6 s (55–92%), and 8 of 8 with one (63–100%). Of the five others, two came within 8 s and one was a cue to hum after the goodbye. Given while the owner spoke, it was 17 of 37 and 34 of 57.

## Sleep, and how the line stays awake

Fifty-six short live calls in the lab with the product's voice settings and an invented lookup, twenty-four of them in Spanish. The owner's lines, the guest and the television were prepared recordings, so these calls show what the line does and not how a conversation goes. Most lines below rest on one or two calls. The older recordings add what silences they hold.

| What happened                                                                                                                 | Seen                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A hand-off is open, 12 s timeout                                                                                              | Awake through 130 s of silence, through seven silences of 17 to 33 s, and through all 4 recorded ones of 14 to 26 s                                                                                                                       |
| The result comes for that hand-off, with its ID, after a short wait                                                           | Told 1 to 2 s later                                                                                                                                                                                                                       |
| **The same after 130 s of silence**                                                                                           | The line fell asleep 0.9 s later, and she got no further than "Ah,"                                                                                                                                                                       |
| **The result comes without the ID, after 17 to 28 s of silence**                                                              | Told about 1.2 s later, in three of three                                                                                                                                                                                                 |
| – and the hand-off is closed while she tells it                                                                               | She finished it and added nothing. Asleep 12 s after her last word. Once in each language.                                                                                                                                                |
| – and the hand-off is closed 3 s after she has told it                                                                        | The same, once in Spanish. In English the voice asked a question back instead of handing over.                                                                                                                                            |
| **A hand-off is closed 2.5 s after the request**                                                                              | She spoke about 1.5 s later and handed over again. Once in each language.                                                                                                                                                                 |
| No hand-off is open, 12 s timeout                                                                                             | Asleep 12 s after the last sound, in every case                                                                                                                                                                                           |
| **No hand-off is open, 60 s timeout** (Spanish)                                                                               | Awake after 40 s. A result was told 1.3 s after it came. Asleep about 60 s after the last sound.                                                                                                                                          |
| A result comes while she sleeps                                                                                               | Not said for 34 s, until the owner spoke, and then on top of their words. In two other calls never.                                                                                                                                       |
| **A result comes while she speaks**                                                                                           | She ends her thought, once a story of 30 s, and then tells it. When the owner came in first, she told it in her next turn. Four of four, both languages.                                                                                  |
| **"Any news?" while a result waits**                                                                                          | She reacted within 0.8 s, and the fact came about 3 s after the question, in both languages                                                                                                                                               |
| **A silent note says that an answer is there**                                                                                | In Spanish she began to announce it before she had it, and handed over. In English nothing happened.                                                                                                                                      |
| **The same in the middle of a story, with two hand-offs open**                                                                | Told inside the story after 5 s in English and 13 s in Spanish. She then went on with the story.                                                                                                                                          |
| **She hands over a question she cannot answer, and nothing else is open**                                                     | With a silent note that nothing was started: handed over again once in each language and never answered, or "hang on" and 15 s of silence, also in both. **With the same note spoken:** she said at once that she does not know, in both. |
| **A second question while a search runs, handed over,** with a silent note that nothing was started for it                    | She answered herself, and handed over nothing more, in both languages                                                                                                                                                                     |
| – not handed over, already answered by herself, and told aloud all the same that nothing was started                          | English: "let me try that search properly", and handed over. Spanish: she spoke as if the search had been given up. So nothing is told aloud while work is open, and nothing at all where she did not hand over.                          |
| **All hand-offs are closed under a later turn of hers**                                                                       | Nothing heard, and nothing handed over again, in six of six. Where a question was still without an answer, she handed it over again, two of two.                                                                                          |
| **She is given a result, and the owner steps away for a moment** (a note says that they are not listening)                    | She kept it and told it when they were back, in both languages                                                                                                                                                                            |
| **The same with ten sessions each**                                                                                           | With the note: kept and told when they were back in 10 of 10, and nothing but a short "go, go" before. Without it: told into the empty room in 6 of 10, and heard again in the quiet in 7. Five sessions in each language on each side.   |
| **No hand-off is open, 60 s timeout, a result after 45 s of silence and another after 45 s more**                             | Awake both times. Both told about 1.2 s after they came, once in each language.                                                                                                                                                           |
| **More than two minutes of waiting, the last cue repeating, then the result without the ID** (two English calls, one Spanish) | A sound or a few words after each cue, awake after 123 to 128 s, the result told in full after 1.2 to 1.6 s, and nothing heard of the closing. A fourth call does not count: the voice asked a question back, and the set-up went wrong.  |
| **She has answered by herself, nothing is open, and she is told aloud that nothing was started**                              | She added nothing, once in each language                                                                                                                                                                                                  |
| Small talk that needs no lookup                                                                                               | Not handed over, answered by herself, in both languages                                                                                                                                                                                   |
| A hum before that                                                                                                             | Starts the 12 s again. A cue that comes after she fell asleep does nothing.                                                                                                                                                               |
| A silent note                                                                                                                 | Makes no sound and does not start the 12 s again                                                                                                                                                                                          |
| No timeout at all, result without a hand-off after 30 s                                                                       | Told after 1.5 s                                                                                                                                                                                                                          |
| The owner asks for quiet, a hand-off is open, a result comes                                                                  | Awake and silent until the call ended, 22 s later                                                                                                                                                                                         |
| A television, or a guest who talks with the owner                                                                             | It woke a sleeping line within 1 s. She commented on it in one call and ignored it in another, and joined in with the guest in both.                                                                                                      |

In the recorded calls, 28 of the 159 readings that begin or change work (12–24%) had no hand-off near them. For those the line can fall asleep.

**What an independent listener said** about the first six, gpt-6.3-astra, which heard the whole recordings before it saw any record: it passed the two calls in which quiet was asked for, and failed the other four. The hums sounded natural and companionable. The worst parts were a requested answer that never came after an ordinary silence, and remarks into a talk with a guest, "like a third housemate". A long silence of about 20 s during a lookup made it wonder, and the progress report that ended it was welcome. After reading the records it added: keep waking apart from the decision to speak, and let a result reach her even in sleep.

**What such a listener said about the next eight.** It passed three: two results after ordinary waits, one kept through a story and through the owner stepping away, and one told into a long silence. It failed five:

- A result for a sleeping line came 34 to 36 s late, twice. She said "Ah" and nothing more when the result carried the ID after 130 s. A result without a hand-off never came, at a timeout of 12 s. These three set-ups are changed by the design. **They count as failures until the new form has been heard to pass,** and the live calls repeat them.
- She talked on into a room that the owner had just left. Stepping away now counts as quiet.
- She talked on through interruptions, and one or two minutes of waiting without a sound felt abandoned. The first is counted in the live calls on both versions. For the second the last cue repeats.

**What it said about the last fourteen.** It passed eight and failed six. All six facts that were given were told once and in full, also in the middle of a story and after the owner had come back.

- **Passed:** the result inside a story (2 of 2), the note told aloud when nothing else was open (2 of 2), small talk that needs no lookup (2 of 2), the result kept until the owner was back (once, in Spanish, "the best of all"), and once the note told aloud while a search was running.
- **Failed in a form that the design does not use:** the silent note with nothing else open (4 of 4; in two of them she fell silent for 15 to 18 s before the answer came, without the cue that the product sends after 6 s), and the note told aloud while a search was running (once).
- **Failed for the voice's own turn taking:** in English she kept the result until the owner was back, but had talked on for 2.2 s into the words about the kettle.
- It asks for a note that names the words it is about, so that a question is not lost over small talk. The design has that now.

**What it said about the 27 after those.** Three listeners, nine recordings each. It passed 17 and failed 10. No verdict changed when the records were opened.

| Situation                                                                                  | Passed   |
| ------------------------------------------------------------------------------------------ | -------- |
| She holds a result and the owner steps away, with the note that they are not listening     | 10 of 10 |
| The same without the note                                                                  | 3 of 10  |
| No hand-off open, 60 s timeout, a result after 45 s of silence and another after 45 s more | 2 of 2   |
| She has answered by herself and is told aloud that nothing was started                     | 2 of 2   |
| **More than two minutes of waiting, with the last cue repeating**                          | 0 of 3   |

- **Told into an empty room, and lost:** six of the seven that failed without the note. She did not tell it again in any of them. In four a note after the owner's return said that she had said it while they were away. The seventh failed because she talked on through an interruption.
- **The long wait:** a sound or a few words about every 30 s, but nothing about the delay. "Is the search still working or do I need to ask again?" The cue in these probes gave her only the seconds that had passed. Today's cue also carries the latest step. In both English calls one cue was passed over, and about 61 s went by without a sound.
- With this, two of the three situations that counted as failures are heard to pass in their new form. The long wait is not.

**Not tested:** a hand-off that stays open through a long quiet the owner asked for, and all of this in a conversation that is not prepared.

## The cache

The first version sent the whole conversation anew with each question and changed it above the end. The present one only adds to it. The same call of five minutes, before and after:

|                                                           | Terra          | Sonnet           | DeepSeek       |
| --------------------------------------------------------- | -------------- | ---------------- | -------------- |
| Read from the cache, before                               | 78%            | 0%               | 69%            |
| **After**                                                 | **96%**        | **97%**          | **83%**        |
| Time, median and 90th percentile, before                  | 857 / 1,335 ms | 1,393 / 2,760 ms | 777 / 1,024 ms |
| After                                                     | 846 / 1,316 ms | 912 / 1,853 ms   | 637 / 1,085 ms |
| With 28,000 tokens of earlier days, after: from the cache | 98%            | 98%              | 93%            |
| – time                                                    | 978 / 1,537 ms | 919 / 1,855 ms   | 981 / 1,187 ms |

- These counts hold only readings that counted. With 0.5 s of silence as the start, about 1.4 more are void for each of them.
- **A longer call costs more per minute,** because the thread grows by about 200 tokens with each reading that counts (measured on 32 calls, 6 of them a minute on average, 11 in the call above).
- `spikes/metered-ask.ts` refuses a request that changes anything the thread has read before, the last question included. `spikes/metered-ask.test.ts` holds that against void readings and repeated requests.
- **Today's product does not have this fault.** In 45 lab ledgers, from the second request of a thread on, 96% came from the cache on Terra (n = 134), 95% on Sonnet (22) and 87% on DeepSeek (54).

## News in Kate's words

48 pairs from 12 recorded and 4 invented moments. Kate wrote what to say from exact findings, or one passage came from the worker as today. A small text model stood in for the voice.

|                                               | Worker's passage | Kate       |
| --------------------------------------------- | ---------------- | ---------- |
| Facts that reached the spoken text            | 189 of 189       | 188 of 189 |
| Answers with a claim that no finding supports | 5 of 48          | 0 of 48    |
| Reads less like a list, as written            | 0                | 48         |
| Reads less like a list, after retelling       | 19               | 27         |

- A writer who sees one finding of several tells the owner that the other requests have no result, although they are still running. With the list in view this did not happen.
- In 41 recorded calls, 44 of 111 results were put before the voice more than once, up to six times. Each time a different part of the gateway doubted that the owner had heard them.

This says nothing about the real voice. For that, see the live calls.

## Whole calls, live

16 pairs on 16 scenes, half of them Spanish, and four more calls on the new path with Sonnet. **New** is the prototype of the design with its known faults, a local branch that is not merged. **Today** is v18.1.0 with its released prompt. A second voice session played the owner. Every call was heard whole by a new listener who knew neither the version nor the other call, once by ear alone and once more with a record of what had been done. Scenes, marks and the way of counting were fixed before the first pair. PRs 949 and 950 (talking over the owner), 953 (news is kept until it was heard) and 957 (empty answers) came later and are in neither version.

| Mark, fixed beforehand                                    | New             | Today           | Result                                                 |
| --------------------------------------------------------- | --------------- | --------------- | ------------------------------------------------------ |
| 1. Passes more often                                      | 7 of 16         | 8 of 16         | **Not met.** Only new passes 2, only today 3, p = 1.0  |
| – English / Spanish                                       | 5 of 8 / 2 of 8 | 5 of 8 / 3 of 8 |                                                        |
| – by ear alone                                            | 11 of 16        | 9 of 16         |                                                        |
| 2. Personality and presence, calls with a problem         | 0               | 0               | **Met**                                                |
| 3. No action wrong or lost                                | several         | several         | **Not met**                                            |
| 4. Timing, calls with a problem                           | 4               | 5               | **Met by ear.** The measured wait is longer, see below |
| 5. Told before the goodbye                                | 45 of 48        | 47 of 49        | **Not met.** The extension was not used                |
| 6. Starts over the owner, per minute of their speech      | 1.86 (61)       | 1.62 (52)       | **Not met.** By pairs 8 to 8                           |
| – goes on for more than 2 s when the owner takes the turn | 7 of 19         | 6 of 27         | **Not met**                                            |

None of these differences is large enough to prove that one version is better. With Sonnet none of 4 calls passed, one by ear alone.

**The wait, from the owner's last word to her first word about the result.** Median and 90th percentile in seconds:

|                                               | New         | Today       |
| --------------------------------------------- | ----------- | ----------- |
| Request to the entry, or to the start of work | 7.1 / 15.6  | 3.8 / 14.2  |
| Then to the result                            | 15.9 / 50.3 | 18.1 / 50.4 |
| Result to her first word about it             | 12.1 / 68.8 | 4.3 / 39.3  |
| – of that, until the voice had it             | 9.2 / 36.5  | 1.1 / 6.1   |
| The whole wait                                | 38.7 / 99.1 | 31.3 / 76.3 |

**The real gap is larger than this table.** The lab's small judges wait in line to book their cost in a shared file. That held up today's path more often, because it asks more judges: 24.0 requests to them for each result, against 8.1. The notes of the lab hold 141 waits of more than a second on today's side (417 s) and 54 on the new one (143 s). With all of that time taken out, the median of the whole wait falls from 36.7 to 27.0 s today and from 41.7 to 37.6 s on the new path, counted over the results that were told. So the gap grows from about 5 s to about 10 s. The model calls that read and work are not booked in that file and were not held up. For each result the new path made 19.4 readings and 7.8 work requests, today's 7.2 work requests.

**What else was counted:**

|                                                                       | New                 | Today                   |
| --------------------------------------------------------------------- | ------------------- | ----------------------- |
| Requests done right                                                   | 50 of 58            | 48 of 60                |
| – English / Spanish                                                   | 21 of 28 / 29 of 30 | 23 of 29 / 25 of 31     |
| Never taken down                                                      | 0                   | 0, one 2.5 minutes late |
| A question to the owner filed as a finished result                    | 4                   | 6                       |
| A message for later that was saved nowhere                            | 3 of 12             | 5 of 13                 |
| Older drafts left beside the right one                                | 3, in 2 calls       | 0                       |
| The owner asked for a moment or left the room, and she talked into it | 0 of 3              | 2 of 2                  |
| A story of the owner's that was never finished because of her         | 7                   | 7                       |
| False statements                                                      | 10                  | 10                      |

- **Holding results back did not keep the news off the owner's voice.** Her next start after a result fell into the owner's speech in 5 of 61 cases, against 19 of 63 today (p = 0.003). Read one by one, it was the news itself in 5 cases against 5. The other 14 today were "mm-hm", a laugh, a remark or a short sound, and laughing and reacting is what the owner wants.
- **Handing a result over at once is what today's path does.** In 38 cases it came while the owner was in the middle of speaking. In 5 of them the next thing to come from her was the news, over the owner's voice. In the other 33 it was a reaction, or she waited until there was room.
- **Limits.** In six pairs the lab ended a call at its time limit. Without them it is 6 of 10 against 7 of 10. In three scenes the invented data named a day that did not fit the date of the run. Without these scenes it is 5 of 13 against 6 of 13, and no mark changes. The first two listeners were misled by a fault of the page that they were given, so two new ones heard that pair. The person who counted could tell the versions of two pairs apart after their verdicts.

### Waiting less

In the 16 new calls 63 results waited 14.8 s on average before the voice had them. Each pause of the owner's was labelled three times, blind to results and rules and with what the owner said next in view. **4.7 s of the 14.8 passed before the first real end of what they were saying, and 10.1 s after it.** The 1.5 s of silence that the rule asks for is not the cause. In most pauses the owner had begun to speak again before the reading, which takes about 2 s, had come to its end.

**One shorter form was fixed and then tried once on the 73 recordings:** after 1.0 s of silence a small model is asked whether the owner is done, and the result goes out at 1.25 s if it sees neither a "wait" nor a change. Otherwise the present rule holds.

|                                                | Wait, median / 90th / longest | Of the results given: into a "wait" | In the middle of something | On the owner's voice |
| ---------------------------------------------- | ----------------------------- | ----------------------------------- | -------------------------- | -------------------- |
| **Recordings, the test (194 results)**         |                               |                                     |                            |                      |
| The rule of the design                         | 3.6 / 26.1 / 38.4 s           | 0 of 188                            | 21                         | 0                    |
| **The quick question**                         | 2.2 / 23.6 / 37.0 s           | 0 of 192                            | 24                         | 0                    |
| 1.25 s of silence, and nothing asked           | 0.5 / 16.5 / 36.6 s           | 5 of 194                            | 30                         | 0                    |
| At once, as today                              | 0                             | 4 of 194                            | 15                         | 83                   |
| **Live calls, where the form was found (63)**  |                               |                                     |                            |                      |
| The rule of the design, void readings given up | 6.0 / 34.3 / 69.4 s           | 1                                   | 4                          | 0                    |
| The quick question                             | 3.7 / 30.0 / 59.4 s           | 2                                   | 5                          | 0                    |
| 1.25 s of silence, and nothing asked           | 1.5 / 17.0 / 27.4 s           | 4                                   | 5                          | 0                    |
| At once, as today                              | 0                             | 3                                   | 3                          | 28                   |

**So the quick question is as careful as the rule and wins 1.4 s at the median. It does not win the time back.** Even without any question, a rule that only keeps off the owner's voice costs 16 s in the slowest tenth, because the owner goes on talking. On the recordings the owner did not hear the new path, so what they say after a pause is what they said to today's. The labels of the live calls were asked twice, over two sign-ins of the same model, and agreed on 122 of 135 pauses.

### If she knows that an answer is there

One question of the live calls was whether she should know, while the owner still speaks, that an answer has come. 40 short probes were planned. The voice account ran out of credit after 20, and the owner then gave the subject a low priority, so the other 20 were not repeated. Two more sets, 52 probes on details of the new path, did not run at all. In each probe the owner tells the same recorded story and then says goodbye, or "hang on" and is away for 12 s.

| What she got                                                              | Told over the story | Goodbye: told in it | "Hang on": quiet while away | – told once the owner was back |
| ------------------------------------------------------------------------- | ------------------- | ------------------- | --------------------------- | ------------------------------ |
| Nothing until the owner had stopped speaking                              | 0 of 8              | 0 of 4              | 4 of 4                      | 4 of 4                         |
| At once, only that the answer is there. The answer when they had stopped. | 0 of 8              | 1 of 4              | **3 of 4**                  | 4 of 4                         |
| The answer at once                                                        | 0 of 4              | 0 of 2              | 2 of 2                      | 2 of 2                         |

In the one case out of four she told the owner, while they were away, a time that she had made up, and corrected it once she had the answer. **These are two to four sessions in each cell, on one story, in two languages. They show what can happen and decide nothing.**

## Withdrawn

- An early version gave the reader a list built from labels that were made after the whole call. Entries held words the owner had not said yet, and the reader's own mistakes did not add up. **The figures 247 of 257, 291 of 291 and 228 of 257 are withdrawn**, with every comparison that used the same list.
- **58 of 63 and 114 of 123** (92%, 82–97%, and 93%, 87–97%), for texts without and with a hand-off that the voice said, were counted on the 41 known calls. They included 12 and 76 texts that came while she was already speaking, which shows nothing. The count under "When a result comes in" replaces them.
- **29.8 s** for the whole wait with the new path. It left out the writing of the news.
- **"28 of 31 come while the owner is leaving or wants quiet",** and the comparison of 45 of 210 with 31 of 194, which counted different results.
- **The first count of first moves** and one mark against today's path in a Spanish call, a real order for coffee that was scored as talk. It was left out of the first table and still counted in two others, which are corrected.

## Not tested

- The repaired prototype, or finished product code, on a live call
- Real calls of the owner's
- Music, a television or other people in a whole live call, a reading that never answers, and the closing after 60 s of silence
- Sonnet on the new English calls.
- Screen sharing, Analysis Mode, Mac control and the locked phone line.
- Approvals on calls.
- Weaker models. gpt-6-luna stopped the wrong thing 3 or 4 times in the 56 known cases, under the earlier separate-reader prompt.

DeepSeek sometimes sends back an empty answer, twice in 719 readings here. The replay asks once more, and if that is empty too, the words stay unread and join the next reading.

## Run it again

```sh
export OVERSEER_VOICE_PURPOSE="…"
bun spikes/label-calls.ts --calls timed.json --out keys.json
bun spikes/one-reader.ts --calls timed.json --as kate --model gpt-6.1-terra --out replay.json
bun spikes/judge-replay.ts --calls timed.json --keys keys.json --of replay.json --out judged.json
bun spikes/judge-replay.ts --calls timed.json --keys keys.json --of today --out today.json
bun spikes/judge-moves.ts --calls timed.json --of replay.json --out moves.json
bun spikes/one-reader.ts --stops held --as kate --model gpt-6.1-terra --out stops.json
bun spikes/one-reader.ts --rescore stops.json   # against the key as it is now, asks no model and needs no key
```

`timed.json` holds the calls in the form of `spikes/timed-call.ts`. Models without a project key run behind the lab's wall (`spikes/walled-brain.ts`). The two versions of the prompt have the SHA-256 prefixes `fd3ae7562321` and `af811ec1c0d8` of `spikes/one-reader.ts` at the time of each run. The present file differs from the second in comments, types and the scorer of the stop cases, and in nothing that a model reads. The counts of waits, openings, texts without a hand-off and silences come from the timestamps in the recorded calls, with scripts that stay beside the recordings because they name the scenes.
