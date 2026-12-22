# Recorded phone environments

These local mono excerpts come from [CC0](https://creativecommons.org/publicdomain/zero/1.0/) field recordings on Freesound.

- [Overcrowded busy restaurant.wav by dersinnsspace](https://freesound.org/people/dersinnsspace/sounds/424974/) supplies the restaurant profile.
- [Office Ambience.wav by 170026](https://freesound.org/people/170026/sounds/407735/) supplies the call center profile.

The excerpts start seven seconds into the high-quality MP3 previews. They use a 105 Hz high-pass filter, short fades at the loop boundaries and 24 kHz mono encoding. The harness sets the room level separately from simulated line interruptions and mixes both into the audio Marta hears.

Use the phone price runner's `--repeat` scenario to interrupt the restaurant's reply once. The interruption uses audio activity only. The recorded loss of speech proves that the audio path was exercised. Compare what the venue said with what reached the assistant, then listen for whether the missing information mattered and how the speakers recovered it. A volunteered restatement can resolve the errand without demonstrating a request for clarification.

The live room mix and the listening copy have separate controls. For recorded rooms the venue microphone gain is 0.36 before the handset filter. The raw stereo recording keeps this mix on the left and the dry assistant on the right. The mono phone recording filters the assistant channel and balances the speakers using the 95th percentile of 100 ms window energies, once per call. This keeps the room at its original level relative to the venue and preserves pauses. The estimated levels can be unreliable with very little speech or loud transients.
