import { describe, expect, test } from "bun:test";
import type { OperatorLane } from "@overseer/operator-contract";
import { OperatorSlot } from "./operator-slot.ts";

function slotWithLog() {
  const log: string[] = [];
  const slot = new OperatorSlot<{ commandId: string; sessionId: string; lane: OperatorLane }>({
    persistSettling: (task) => log.push(`settling:${task?.sessionId ?? "none"}`),
    onIdle: () => log.push("idle"),
    onOrphanedAborts: () => log.push("orphaned"),
  });
  return { slot, log };
}

const task = { commandId: "c1", sessionId: "voice-1", lane: "work" as const };
const reconcile = async () => undefined;

describe("operator slot", () => {
  test("a task moves from claiming through sending to running, and frees the slot when it ends", () => {
    const { slot, log } = slotWithLog();
    expect(slot.state).toBe("idle");
    slot.claim(task);
    expect(slot.state).toBe("claiming");
    const answered = slot.beginSend(task);
    expect(slot.state).toBe("sending");
    answered();
    answered();
    expect(slot.state).toBe("running");
    slot.endTask(task);
    expect(slot.state).toBe("idle");
    expect(slot.holder).toBeUndefined();
    expect(log).toEqual(["idle"]);
  });

  test("a second task cannot claim a held slot", () => {
    const { slot } = slotWithLog();
    slot.claim(task);
    expect(() => slot.claim({ commandId: "c2", sessionId: "voice-1", lane: "work" })).toThrow(
      /claiming/,
    );
  });

  test("an interrupt cannot overtake a send, and nothing is sent while one is pending", async () => {
    const { slot } = slotWithLog();
    slot.claim(task);
    const answered = slot.beginSend(task);
    expect(() => slot.abortSent("cancel", task.commandId, reconcile)).toThrow(/overtake/);
    let quiet = false;
    const waiting = slot.afterSends().then(() => (quiet = true));
    await Promise.resolve();
    expect(quiet).toBe(false);
    answered();
    await waiting;
    slot.abortSent("cancel", task.commandId, reconcile);
    expect(slot.state).toBe("aborting");
    expect(slot.maySend(task)).toBe(false);
    expect(() => slot.beginSend(task)).toThrow(/aborting/);
  });

  test("an ambiguous interrupt holds the slot after its task ends until it is answered", () => {
    const { slot, log } = slotWithLog();
    slot.claim(task);
    slot.beginSend(task)();
    slot.abortSent("cancel", task.commandId, reconcile);
    slot.abortAnswered("cancel", "indeterminate");
    expect(slot.state).toBe("aborting");
    expect(slot.abortInFlight(task.commandId)).toBe(false);
    slot.endTask(task);
    expect(slot.state).toBe("aborting");
    expect(slot.free).toBe(false);
    expect(slot.holder).toBe("voice-1");
    expect(slot.unresolvedAborts().map(({ commandId }) => commandId)).toEqual(["cancel"]);
    expect(log).toContain("orphaned");
    slot.abortAnswered("cancel", "accepted");
    expect(slot.state).toBe("idle");
    expect(log.at(-1)).toBe("idle");
  });

  test("an accepted interrupt's turn settles before the slot is free, durably", () => {
    const { slot, log } = slotWithLog();
    slot.claim(task);
    slot.beginSend(task)();
    slot.abortSent("cancel", task.commandId, reconcile);
    slot.abortAnswered("cancel", "accepted");
    expect(slot.state).toBe("running");
    slot.endTask(task, true);
    expect(slot.state).toBe("settling");
    expect(slot.settlingFor).toBe("c1");
    slot.settled();
    expect(slot.state).toBe("idle");
    expect(log).toEqual(["settling:voice-1", "settling:none", "idle"]);
  });

  test("what she writes unasked holds the thread, and no task starts until it has ended", () => {
    const { slot, log } = slotWithLog();
    const end = slot.beginWriting("voice-1");
    expect([slot.state, slot.free, slot.holder]).toEqual(["writing", false, "voice-1"]);
    expect(slot.task).toBeUndefined();
    expect(() => slot.claim(task)).toThrow(/writing/);
    expect(() => slot.beginWriting("voice-2")).toThrow(/writing/);
    end();
    expect([slot.state, slot.holder]).toEqual(["idle", undefined]);
    slot.claim(task);
    // Ended twice, it frees nothing that a task holds by now.
    end();
    expect(slot.state).toBe("claiming");
    expect(log).toEqual(["idle"]);
    expect(() => slot.beginWriting("voice-1")).toThrow(/claiming/);
  });

  test("a restart restores a recovered task, or a turn an earlier process was settling", () => {
    const recovered = slotWithLog().slot;
    recovered.restore(task, false, false, undefined);
    expect(recovered.state).toBe("claiming");
    recovered.claim(task);
    expect(recovered.state).toBe("claiming");

    const settling = slotWithLog().slot;
    settling.restore(undefined, false, true, "voice-2");
    expect(settling.state).toBe("settling");
    expect(settling.holder).toBe("voice-2");
    expect(settling.settlingFor).toBeUndefined();
  });
});
