# Desktop conversation acceptance

The desktop shows the owner's one conversation ([ADR 0005](../adr/0005-one-continuous-conversation.md)). The daemon keeps it in sessions and names the one that this computer goes on with. All computers of the owner share theirs.

## User contract

- The app opens at the newest message of any device. Typing and Start voice go on from there. Nobody chooses, resumes or starts anything.
- Work on another device shows its state and place. What waits for the owner there is shown in full and can be answered here. The first answer counts, and the card says what was decided and where. An update of the app waits for a card only as long as it can be answered here.
- The chat says when it loads, is offline or cannot reach Overseer. It never looks empty because of that.
- A message written meanwhile waits in sight, can be taken back and is sent once. It waits until the daemon has named the part it belongs to, and not for the rest of the conversation. A half-written one survives a reload, a restart and an update, which therefore does not wait for it. Files stay when the connection or the part changes, and are uploaded again with their message. Those of a waiting message also stay when only the window opens again, from the moment it was sent. They do not survive a restart, so an update waits until they were sent or removed, and one that is gone is named as missing. Nothing is sent without it unnoticed. What was written for one Overseer never goes to another one that the app is pointed at later, and is there again when the app comes back to the first. Their conversations tell them apart, so a new address or control token for the same Overseer changes nothing.
- A new voice, persona or model holds from the next message, side question, lookup or call on, also if it was chosen on another device. Running work and a call keep theirs until they are over. A side question does not wait for messages that are still on their way. One that finds no connection says so in its panel and stays written. So does one that still waits when a call starts. `/contact`, `/drive` and `/look` cannot wait: beside a message or a request that is not finished they say so before their dialog opens. A call begins only in the part that the daemon names. If it names none for 15 seconds, there is no call, and the app says that Overseer is out of reach.
- After a break during a call the chat connects again by itself. The call goes on, and can be ended all the time.
- A question of hers waits until it is answered or the request ends, whatever she does meanwhile.
- When another computer goes on, this one keeps reading and takes the conversation back only when the owner uses it. During a call on another computer it waits for the end of the call.
- Reset and deletion are under **History** in Settings. It never continues an old conversation, and the chat goes on where it was. It lists the parts from the owner's computers. **Delete everything** covers all devices and says so.
- A part with outstanding work can be neither reset nor deleted. A deletion that failed or stays uncertain remains visible and can be tried again. Success is shown only after the backend and the ledger confirm it.

## Verification

Run the focused contracts from the repository root:

```sh
bun test apps/desktop/src packages/ui/src/chat packages/ui/src/history-panel.test.tsx apps/control/src/conversation-reader.test.ts apps/control/src/control-takeover.test.ts
```

Check the page in both color modes, wide and narrow, against a synthetic daemon:

```sh
bun run --cwd apps/desktop build && bun run --cwd apps/android build
node scripts/check-halo-workspace.mjs
```

`mise run desktop:qa` runs Electron against the real control service in the worktree's guest, with a temporary ledger and profile. Its conversation began on a phone and on this computer. Only the answers are synthetic. The run:

1. opens at the newest message, shows the card of a phone that is gone and approves it with one tap: the car is booked once;
2. gets an answer, and reads back to the first day;
3. stops the daemon, writes, reloads the window and starts the daemon again: the message arrives once and the draft is still there;
4. lets a second computer take over, reads what it says and takes the conversation back;
5. is kept out by a call on that computer and sends the waiting message after it;
6. opens History, resets an earlier part and goes on where it was.

`"$HOME/.agents/skills/sky-box/scripts/sky-box" test -- --carry-on` runs what comes between the owner and the conversation: two files of one name across a restart, a message with a file across a reload and a restart, another voice right before a call, a break during it, and another voice before a side question and the one after it. `/contact`, `/drive` and `/look` need an app that runs its own daemon. The page check covers their way to the right part.

`"$HOME/.agents/skills/sky-box/scripts/sky-box" test -- --lock` locks and unlocks the real screen of a macOS guest. A result that ends while the Mac is in use wakes the phone after 20 seconds, and one that ends behind the lock screen at once, also if the app only started there and somebody then touches the mouse. Nothing is marked as read until the screen is unlocked. What the app said and how long the phone waited is in `lock.json`.

Both save the screenshots, a recording and the parts that the daemon named. For a manual take, `sky-box up` leaves the same app open. Release the lease afterwards.
