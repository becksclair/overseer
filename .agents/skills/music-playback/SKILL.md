---
name: music-playback
description: Use when the user asks to play music on their Android phone, change what will play after a voice call, or cancel pending playback. Handles tracks, artists, named playlists and personal libraries.
---

Use the music app the caller named, or the one already established in the conversation. If the app is unclear, ask which one to use.

1. Use `find_android_intents` with the app name and the user's goal. Choose a candidate returned by this phone for this conversation.
2. For a named playlist, artist or song, choose `play_from_search`. Call `run_android_intent` with its candidate ID, the exact name as `query`, and `mediaType` set to `playlist`, `artist`, or `track`. For a song, include the artist if known. For saved tracks or another personal collection, use the collection page the app actually advertises. Opening that page may still require the caller to tap Play.
3. Report the receipt in plain language. With `after_call`, scheduling has succeeded. Give one final, speakable reply naming the action you completed: “I’ve queued [selection] on [app] for when we hang up. Anything else?” If asked to finish an outstanding part, check whether a separate request remains. For playback alone, the queued selection fully answers the request. Keep the closing exchange focused. Kate asks “Anything else?” once, then waits silently. If the caller asks for something else, handle it. On a decline, say a short goodbye and hang up. Skip social follow-ups about the music. The phone sends the action after releasing call audio. With `requested`, a short acknowledgement such as “Dua Lipa Essentials, coming up” is enough. With `opened`, name the page. With `awaiting_tap`, explain which notification to tap. Keep delivery receipts and playback verification out of ordinary conversation. Mention a problem only if the action failed or the caller needs to do something.
4. A new playback request in the same call replaces the pending selection. If the caller changes their mind about music, use `cancel_after_call_playback` and confirm the result.
