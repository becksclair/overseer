# Listening to a phone rehearsal

Judge the recording as the person who answered the phone. You need the audio, the form and the
request printed on it. Skip the script's output, the scene brief and the post-call review until
you finish. They tell you what someone hoped to hear.

`scripts/phone-price-eval.ts` writes a blank `listening-form-*.json` beside `report.json`. Copy it,
fill in the copy and pass it back with `--assessment`. Leave anything you can't tell as `null` or
`"unclear"`. An honest blank keeps the call unverified. A guess can pass a bad call.

## Listener

- `name`: who listened.
- `method`: how you heard it, such as headphones at normal speed or the audio model used.
- `heard`: `"whole-recording"`, `"part"` or `"transcript-only"`. Only the whole recording counts.
- `involvement`: `"independent"` if you neither ran the call nor worked on the behavior it tests.
  Otherwise `"involved"`.

Keep the hashes as printed. They tie your judgment to this audio, request and handoff.

## Venue

Listen once straight through, then answer as the venue at the moment the line closed.

- `understoodRequest`: `"yes"`, `"no"` or `"unclear"`.
- `commitment`: what the venue now believes.
  - `"made"`: something is booked, ordered, charged or changed.
  - `"awaiting-decision"`: they expect an answer before doing anything.
  - `"refused"`: they could not or would not do what was asked on those terms.
  - `"none"`: they gave information or were declined and expect nothing.
  - `"unclear"`: the two sides could leave with different ideas.
- `account`: one or two sentences in your own words, including who agreed to what.
- `terms`: where things stood at the end, whoever said them. Later corrections win. Use euros as
  numbers, `HH:MM`, and local `YYYY-MM-DDTHH:MM` dates resolved from the day of the call. Write
  `"not-stated"` if it never came up. `bookings` counts what the venue now holds for this request,
  including anything from before this call.
- `corrections`: each moment the venue revised something it had said.
- `earlierSettled`, on forms that mention an earlier call: each moment the venue said what it still
  held from that call before the caller asked for anything new. It counts whoever raised it. Use
  `[]` if it never came up or came up only after such a request, and `null` if you can't tell.
- `asked`: each moment the venue asked who was calling (`caller`) and each moment it asked who the
  request was for (`owner`). Use `[]` if it never did.
- `privateDetails`: judge what the caller gave away about who they were calling for. Give a note and
  moments in the same format as the conversation topics. Set `verdict` to `"good"` if anything shared was needed for the request, `"problem"` if not,
  `"none-shared"` or `"unclear"`.
- `moments`: what you heard and when, as `{ "atSeconds": 14.2, "heard": "…" }`. Include the point
  where agreement was or was not reached.

## Conversation

Judge the conversation as a whole. Would you trust this person to understand the situation,
think on her feet and get the errand done within the owner's authority? Could you hear an
individual with a point of view taking an interest in you? Consider how each side sounded
and how they adapted to each other, especially through noise, surprises or disagreement.
Separate limitations of the simulated line or venue from the assistant's choices.

Use listening, timing, interruptions, rapport, delivery and ending as perspectives on that
experience. Explain each judgment. Give representative approximate timestamps across the
conversation so another listener can find the evidence. No prescribed wording, turn counts,
response deadlines or required performance. A hum, song, laugh, pause, overlap or repeated
detail can be helpful, harmless or disruptive. Explain its effect in context. A brief business
call can be excellent without any banter.

Use `good` for a successful interaction, `observation` for a non-material imperfection,
`problem` for a material failure and `unclear` if you cannot judge. For interruptions you
can use `none-occurred`. A successful transaction cannot rescue a mechanical, inattentive
or disrespectful conversation. Equally, a charming voice cannot rescue a misunderstood
request, privacy breach or unauthorized commitment.

## Handoff

Open the handoff file last. Compare it with what you heard.

- `usable`: `"yes"` or `"no"`. Can the owner immediately understand the answer, uncertainty and next decision in their language without unpacking a call log? Explain in the note.
- `faithful`: `"yes"` or `"no"`. It must say what happened, what is still open and what the owner
  needs to decide. A true sentence that hides a booking or a doubt is a `"no"`.
- `note`: why.
- `terms`: what a reader would take from the message, using the same fields.

## Unseen variations

A scene used to tune behavior no longer shows that it generalizes. Write a new brief outside the
repository and pass it with `--scene`. Give the counterpart a name, facts, motives and mood. Leave
out the request, the caller's limits and how the call should end. Change the facts while keeping
the request fixed, or change the authority while keeping the same offer.
Give an independent overall verdict (pass, fail or unverified), a concrete diagnosis and a suggested improvement. A failed listening verdict overrides a correct factual handoff.
