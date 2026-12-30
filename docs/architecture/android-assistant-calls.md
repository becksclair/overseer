# Calls from the assistant button

The phone's assistant button starts a call over whatever is on the screen, without opening the app. The owner must always see that a call is on, whom they talk to, and how to end it with one tap.

On a locked phone the button asks the owner to unlock first. An optional switch next to **Default digital assistant** lets the same press start the call after Android confirms the unlock. A fingerprint can unlock the phone before the prompt appears. The request stays valid while the prompt is open, even if the owner presses again. Cancelling, turning the screen off or getting an error while still locked discards the request. The panel gets no screen text from a locked press.

## What shows the call

| Where the owner is                               | What shows the call                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| Any other app, the home screen or recent apps    | The call window, and the call in the status bar where Android has a chip |
| The same places after **Hide**                   | A small window with the portrait and a button that ends the call         |
| Overseer                                         | The normal call view. The window goes away once that view is up          |
| The lock screen                                  | The call notification. The window comes back when the phone is unlocked  |
| Anywhere the window cannot open or does not stay | The call notification comes up by itself and stays on the screen         |

The press itself gives a short vibration and a window that says "Calling…". The window and the notification carry the name and portrait of the persona on the call. The notification always has **Hang Up**, and a tap on it opens the app in the call.

A call that began in the app shows in the same ways while the owner is in another app.

## The window

`OverseerVoiceInteractionSession` draws the window. Android gives it to the active assistant, so it needs no permission to draw over other apps. Android also takes it away: on Home, for recent apps, and for its own dialogs. `CallWindow` puts it back for as long as the call runs. Something that closes the window four times in a row, each time within 1.5 seconds, wins, and the notification comes up instead. The same happens if the window was asked for and nothing was drawn within 1.5 seconds. That is a check of what the owner sees, since Android reports a window as shown before it is.

The window takes no focus. **End** ends whatever call runs on the phone, also while there is no connection to the server. Back, the keyboard and the system bars belong to the app below, and only the painted part takes touches. It is part of screenshots, because a protected window would black out every screenshot that the owner takes during a call.

A second press shows the same call again and offers the text of the new screen. In Overseer itself the window leaves again after a moment. A press for a call that ends in the same moment shows the end and does not start another call. See [screen context](android-assistant-screen-context.md).

## One call, two owners

`AssistantVoice` runs the call while the app is away, and the app's plugins run it once the page is in front. The call itself does not change hands: its foreground service, audio route, media connection, session and start time are objects that pass from one owner to the other. The new owner opens its own control connection with the same `voiceCallId`, which the daemon takes as a resume with a higher `connectionEpoch`. The media does not depend on that connection, so the audio goes on while it changes.

- **The app opens during a call.** The page asks for the call with `takeOver` and gets it when the call is up and the app is in front. A call that is still connecting stays with `AssistantVoice` until then. The window stays until the page listens to the media (`adopt`), so there is always a button that ends the call. If the call ends before that, the native side ends it and tells the page.
- **The app goes to the background.** The page keeps the call, and the window shows it.
- **The app is swiped away or its activity is destroyed.** `giveBack` returns a call that came from the button, and it goes on. A call that began in the app ends, as it always did. Android can stop and destroy the old activity after a new one is on the screen, so the call goes back before the new page loads, and an activity that is no longer the current one changes nothing.
- **Android ends the process.** The microphone and the media end with it, so no call is left that nobody shows.

The owner's mute goes with the call, and the window says "Muted". A screen capture belongs to one connection and is withdrawn when the call changes hands.

`VoiceCallService.end` forgets the call before it stops, so nothing that is still finishing can bring the notification back.

[Android session lifecycle](../testing/android-session-lifecycle.md#calls-from-the-assistant-button) says how to try all of this without a real voice.
