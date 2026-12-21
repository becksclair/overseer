import { expect, test } from "bun:test";
import type { OperatorModelChoice } from "@overseer/protocol";
import { mountBrainModel } from "./operator-picker.ts";

test("Reset refreshes the Brain badge and ignores late replies from the previous generation", async () => {
  const elements: HTMLElement[] = [];
  const root = {
    ownerDocument: { createElement: () => ({ setAttribute() {}, append() {}, hidePopover() {} }) },
    append: (...children: HTMLElement[]) => elements.push(...children),
  };
  const requests: ReturnType<typeof Promise.withResolvers<OperatorModelChoice>>[] = [];
  const badge = mountBrainModel(root as unknown as HTMLElement, () => {
    const read = Promise.withResolvers<OperatorModelChoice>();
    requests.push(read);
    return read.promise;
  });
  badge.setSession("session", 1);
  badge.setSession("session", 1);
  badge.setSession("session", 2);
  expect(requests).toHaveLength(2);
  requests[1]!.resolve({ instanceId: "brain", model: "deepseek", effort: "high" });
  await requests[1]!.promise;
  requests[0]!.resolve({ instanceId: "brain", model: "previous" });
  await requests[0]!.promise;
  expect(elements[0]!.title).toBe("deepseek · high");
});
