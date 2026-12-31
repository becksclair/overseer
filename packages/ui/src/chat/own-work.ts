import type { EventEnvelope } from "@overseer/protocol";
import { createHeldTasks, type HeldTask, operatorTask } from "../chat-events.ts";

/**
 * What the leg of this device works on now, and which of its requests still wait. Work from a call
 * and a typed request can both be running.
 */
export function createOwnWork() {
  const held = createHeldTasks();
  /** Oldest first. */
  const running = new Set<string>();
  const newest = () => [...running].at(-1);

  function apply(event: EventEnvelope) {
    held.apply(event);
    const started = operatorTask(event);
    if (started) running.add(started);
    if (event.taskId === undefined) return;
    switch (event.type) {
      case "TaskAccepted":
        if (!event.payload.queued) running.add(event.taskId);
        else running.delete(event.taskId);
        break;
      case "TaskCompleted":
      case "TaskFailed":
      case "TaskCancelled":
        running.delete(event.taskId);
        break;
    }
  }
  function clear() {
    held.clear();
    running.clear();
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
    /** Of several the newest, and once that has ended the one before it. */
    get running() {
      return newest();
    },
    waiting: () => held.list(),
    /** The task that Stop cancels. */
    stopTarget: () => held.stopTarget(newest()),
  };
}
