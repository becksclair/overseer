/**
 * Preloaded into the lab's daemon by `hang-up-lab.ts`. Every judge of what a call left to do says that
 * there is something, so that the hang-up itself is passed on as work. Everything else is as it is.
 */
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";

type Judges = {
  judgePromise: () => Promise<boolean>;
  opts: { judgeLastWords?: () => Promise<boolean> };
};
const { prototype } = OpenAiLiveGateway;
const { createCall } = prototype;

prototype.createCall = function (input) {
  const judges = this as unknown as Judges;
  judges.judgePromise = async () => true;
  judges.opts.judgeLastWords = async () => true;
  return createCall.call(this, input);
};
console.log("Every hang-up is passed on as work");
