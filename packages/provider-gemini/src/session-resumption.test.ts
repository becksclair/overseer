import { describe, expect, test } from "bun:test";
import { geminiEnabled } from "@overseer/protocol";
import { GeminiSessionResumption } from "./session-resumption.ts";

describe.skipIf(!geminiEnabled(process.env))("GeminiSessionResumption", () => {
  test("fails closed before the provider advertises a resumable checkpoint", () => {
    const resumption = new GeminiSessionResumption();

    expect(resumption.plan("transport-closed")).toEqual({
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "no-resumption-update",
    });
  });

  test("reconnects from the newest provider-advertised handle", () => {
    const resumption = new GeminiSessionResumption();
    resumption.accept({ resumable: true, newHandle: "checkpoint-1" });
    resumption.accept({ resumable: true, newHandle: "checkpoint-2" });

    expect(resumption.plan("go-away")).toEqual({
      kind: "resume",
      trigger: "go-away",
      handle: "checkpoint-2",
      sessionResumption: { handle: "checkpoint-2" },
    });
  });

  test("invalidates an older handle when the provider marks the session non-resumable", () => {
    const resumption = new GeminiSessionResumption();
    resumption.accept({ resumable: true, newHandle: "stale-checkpoint" });
    resumption.accept({ resumable: false, newHandle: "" });

    expect(resumption.plan("go-away")).toEqual({
      kind: "fail-closed",
      trigger: "go-away",
      reason: "provider-non-resumable",
    });
  });

  test("fails closed on malformed positive or ambiguous updates", () => {
    const resumption = new GeminiSessionResumption();
    resumption.accept({ resumable: true });
    expect(resumption.plan("transport-closed")).toEqual({
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "invalid-resumption-update",
    });

    resumption.accept({ newHandle: "untrusted-without-resumable" });
    expect(resumption.plan("transport-closed")).toEqual({
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "invalid-resumption-update",
    });

    resumption.accept({ resumable: true, newHandle: ["not-a-string"] } as unknown as {
      resumable: boolean;
      newHandle: string;
    });
    expect(resumption.plan("transport-closed")).toEqual({
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "invalid-resumption-update",
    });
  });

  test("accepts a later fresh resumable checkpoint after a non-resumable boundary", () => {
    const resumption = new GeminiSessionResumption();
    resumption.accept({ resumable: false });
    resumption.accept({ resumable: true, newHandle: "fresh-checkpoint" });

    expect(resumption.plan("transport-closed")).toEqual({
      kind: "resume",
      trigger: "transport-closed",
      handle: "fresh-checkpoint",
      sessionResumption: { handle: "fresh-checkpoint" },
    });
  });
});
