import type { EventEnvelope } from "@overseer/protocol";
import { createHeldTasks, type HeldTask } from "../chat-events.ts";

/** What the leg of this device works on now, and which of its requests still wait. */
export function createOwnWork() {
  const held = createHeldTasks();
  let running: string | undefined;

  function apply(event: EventEnvelope) {
    const started = held.apply(event);
    if (started) running = started;
    switch (event.type) {
      case "TaskAccepted":
        if (!event.payload.queued) running = event.taskId;
        else if (running === event.taskId) running = undefined;
        break;
      case "TaskCompleted":
      case "TaskFailed":
      case "TaskCancelled":
        if (running === event.taskId) running = undefined;
        break;
    }
  }
  function clear() {
    held.clear();
    running = undefined;
  }

  return {
    apply,
    clear,
    /** Starts anew from the events of the leg that the chat was read with. */
    restore(events: readonly EventEnvelope[]) {
      clear();
      for (const event of events) apply(event);
    },
    /** Adds what the daemon says is waiting. */
    hold: (tasks: readonly HeldTask[]) => held.restore(tasks),
    get running() {
      return running;
    },
    waiting: () => held.list(),
    /** The task that Stop cancels. */
    stopTarget: () => held.stopTarget(running),
  };
}
