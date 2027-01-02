# Calls from the assistant button

The phone's assistant button starts a call over whatever is on the screen, without opening the app. The owner must always see that a call is on, whom they talk to, and how to end it with one tap.

As decided on 2 January 2027, a press on a locked phone opens Android’s unlock prompt and starts the call automatically once Android confirms the unlock. Calls from the watch still start without unlocking the phone. A fingerprint can unlock the phone before the prompt appears. The request stays valid while the prompt is open, even if the owner presses again. Cancelling, turning the screen off or getting an error while still locked discards the request. The panel gets no screen text from a locked press.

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

## Opening other apps

`PhoneApps` opens what the owner asks for, such as a link, directions or an app's own action. Every way in uses it: the page while it is connected, `AssistantVoice` in a call from the button, and `PhoneMedia` when the daemon has to wake the phone. The page loses its connection as soon as another app covers it outside a call, so a typed request then goes through the same wake as a search for files. What an app offered and the music that waits for the end of a call survive a change of owner.

On an unlocked phone it opens at once, also over another app. Android normally forbids that to an app in the background. It binds the voice interaction service of the default assistant with `BIND_ALLOW_BACKGROUND_ACTIVITY_STARTS`, which lifts the limit for as long as that service is bound. A press on the button does the same for the session. After a forced stop the service is only bound again by a press, a reboot or a new choice of the assistant.

`startActivity` does not say when Android refuses. `StrictMode` reports it through `detectBlockedBackgroundActivityLaunch`, and then, as on a locked phone, a notification waits for a tap and the answer is `awaiting_tap`. While Overseer itself is in front the start is always allowed, so the answer goes out at once, before the page loses its connection. `startAssistantActivity` is not used, because it puts the other app into the layer of the assistant.

She asks for something in Android's own terms: an action, a link of any scheme or a file, extras, and an app if it matters which one (`AndroidRequest`). Android says which apps take it, so nothing in Overseer lists any. If one does, or the owner has a usual one, it opens. If several do, Android asks the owner. If the named app does not, she hears which others would. `find_android_intents` reads from an app's manifest what it accepts, with its own link schemes and file types.

Only exported activities of other apps are used. Overseer may place calls itself, so anything that needs `CALL_PHONE` is refused here: such a call would run where nobody sees it. The dialler opens with a number. A web address inside a request, also as a parameter of another scheme, follows the same rule as `open_link` (`addressesOpenedBy`), except where the owner still has to finish what opens, as when they share something.

A file opens through the media store, and only the app that opens may read it. Its reference tells the phone whether the row still holds the same file. A file that is not on the phone yet is saved there first, as `save_to_phone` does. `VIEW` with Google Drive shows a local PDF in Drive's viewer and uploads nothing. `SEND` is what offers to upload it.

The call goes on, and its window becomes small so that it does not cover what was opened. If the other app plays sound, it takes the audio focus for good. The call then asks for the focus again and lets others play more quietly beside it (`CallAudioDevices`). Android turns the other app down by about 14 dB and brings it back when the call ends. A phone call still interrupts both.

## Commands on the phone

`run_on_phone` runs a bash script in [Termux](https://termux.dev) on the owner's phone and returns its stdout, stderr and exit code. It goes the same way as an app that opens: over the live connection of the page or a call, or else through the wake that files use. So it works with the phone locked too. `PhoneCommands` hands the script to Termux's `RunCommandService` as a foreground service, because Android lets an app in the background start no other kind in a Termux that has not been used for a while.

**What a phone needs**

1. Termux from F-Droid or GitHub. The one from Google Play has no such service in its source. It is untested.
2. `allow-external-apps = true` in `~/.termux/termux.properties`. It counts at once.
3. The Android permission to run commands in Termux, which Overseer asks for.
4. Termux:API from the same source, only for the `termux-*` commands that use the phone's hardware. They also need `pkg install termux-api`, and Android asks for what each of them uses.

**Commands in Termux** in the app's settings shows which of these is left and leads to it. She hears the same from the tool. Termux shows a notice of its own each time it refuses for want of the second, so the settings keep its last answer and ask it again only after the owner went there. Scripts reach `/sdcard` once Termux may use the phone's files (`termux-setup-storage`). For jobs of many minutes, set Termux's battery use to Unrestricted, or Android may end them.

**Jobs.** A script is a job in `~/.overseer/jobs/<id>` from the start, with its text, output and exit code. `startScript` stays with it as a task of Termux, which keeps Termux's service in front, and holds Termux's wake lock if it takes longer than a few seconds. A second script waits for the end, for a minute at most, and prints what there is. If the job is not done by then, it goes on, and the answer names it. She looks at it again with that name, also days later. Making the folder is what claims a job, so a command that arrives twice runs once. Nothing deletes these folders.

**Which phone.** The one that the owner asks from, as `forCommands` decides. If its app cannot do this yet, nothing runs, and she hears which other phone can. That holds from its first connection on, before it has said anything about its files. A watch stands for the phone it is paired with. From the computer or an iPad, as the device's `callDevice.kind` says, it is the phone that was online last. A job stays with its phone.

**What is not known is said.** Once the phone has taken a command, no answer means that the script may be running. So she gets the job's name and looks at it first. That look finds the script, or says that it never started. On a full phone, a script that was not saved whole does not start, and a job whose exit code was not saved has none. Each start of Termux has an ID of its own, so a late answer never reaches another command after the app was restarted.

Termux cuts what it hands back at 100 KB, and without a word. So an answer holds up to 32 KB of each stream. It says which bytes those are, how to get the others, and in which file all of it is. Base64 keeps the bytes as they are, because Termux changes line ends.

An app that can do this says so with its access to photos and files (`?commands=1`). The tool is there once a paired phone has said it. An older computer takes no notice.

## One call, two owners

`AssistantVoice` runs the call while the app is away, and the app's plugins run it once the page is in front. The call itself does not change hands: its foreground service, audio route, media connection, session and start time are objects that pass from one owner to the other. The new owner opens its own control connection with the same `voiceCallId`, which the daemon takes as a resume with a higher `connectionEpoch`. The media does not depend on that connection, so the audio goes on while it changes.

- **The app opens during a call.** The page asks for the call with `takeOver` and gets it when the call is up and the app is in front. A call that is still connecting stays with `AssistantVoice` until then. The window stays until the page listens to the media (`adopt`), so there is always a button that ends the call. If the call ends before that, the native side ends it and tells the page.
- **The app goes to the background.** The page keeps the call, and the window shows it.
- **The app is swiped away or its activity is destroyed.** `giveBack` returns a call that came from the button, and it goes on. A call that began in the app ends, as it always did. Android can stop and destroy the old activity after a new one is on the screen, so the call goes back before the new page loads, and an activity that is no longer the current one changes nothing.
- **Android ends the process.** The microphone and the media end with it, so no call is left that nobody shows.

The owner's mute goes with the call, and the window says "Muted". A screen capture belongs to one connection and is withdrawn when the call changes hands.

`VoiceCallService.end` forgets the call before it stops, so nothing that is still finishing can bring the notification back.

[Android session lifecycle](../testing/android-session-lifecycle.md#calls-from-the-assistant-button) says how to try all of this without a real voice.
