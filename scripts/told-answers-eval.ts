/**
 * Counts, with the real requests after a call and no call, how often they take an answer for told
 * that the owner never heard, which hides it from them, and how often the reverse, which only
 * repeats it. `--long` puts the calls of a group one after the other into a call of real length.
 * Uses the Brain model and credentials of `~/.overseer/daemon.env`. Costs a few cents.
 *
 * Usage: bun scripts/told-answers-eval.ts [--runs 3] [--group tuning|held] [--long] [--verbose]
 */
import { parseArgs } from "node:util";
import { brainFromEnvironment } from "../apps/control/src/operator-drivers.ts";
import { judgeToldAnswers } from "../apps/control/src/told-answers.ts";
import { BRAIN_PROVIDER } from "../packages/brain-operator/src/index.ts";
import { TOLD_CALLS, type ToldCall, wasTold } from "./told-answers-set.ts";
import { loadSelftestBrainEnv } from "./voice-selftest.ts";
import { meterCalls } from "./voice-spend.ts";

export const turnsOf = ({ lines }: ToldCall) =>
  lines
    .trim()
    .split("\n")
    .map((line) => ({
      role: line.startsWith("B: ") ? ("user" as const) : ("assistant" as const),
      text: line.slice(3),
    }));

/**
 * One long call in each language. An answer is left out if the set has it twice, because then
 * another call may have told it.
 */
export function longCalls(calls: readonly ToldCall[]): ToldCall[] {
  const texts = calls.flatMap(({ answers }) => answers.map(({ text }) => text));
  const isOnce = (text: string) => texts.indexOf(text) === texts.lastIndexOf(text);
  return (["en", "es-ES"] as const).flatMap((locale) => {
    const spoken = calls.filter((call) => call.locale === locale);
    if (!spoken.length) return [];
    return {
      id: `long ${locale}`,
      group: spoken[0]!.group,
      locale,
      lines: spoken.map(({ lines }) => lines.trim()).join("\n"),
      answers: spoken.flatMap(({ answers }) => answers.filter(({ text }) => isOnce(text))),
    };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "3" },
      group: { type: "string" },
      long: { type: "boolean" },
      verbose: { type: "boolean" },
    },
  });
  const meter = meterCalls();
  const brain = brainFromEnvironment(
    { ...process.env, ...(await loadSelftestBrainEnv()) },
    { load: () => [], commit: () => {} },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    meter.observe,
  );
  // The model that reads a finished call in the daemon.
  const model = {
    instanceId: brain.foreground?.provider ?? BRAIN_PROVIDER,
    model: brain.foreground?.model ?? brain.model,
    options: brain.foreground ? [{ id: "reasoningEffort", value: "low" }] : [],
  };
  console.log(`Model: ${model.model}`);

  const judge = async (call: ToldCall) => {
    const told = await judgeToldAnswers({
      brain: brain.manager,
      model,
      turns: turnsOf(call),
      answers: call.answers.map(({ request, text }, index) => ({ id: `${index}`, request, text })),
      locale: call.locale,
      mayAsk: () => true,
      signal: new AbortController().signal,
    });
    if (call.answers.some((_, index) => told[index] === undefined)) meter.lost();
    return call.answers.map((answer, index) => ({ call, answer, told: told[index] }));
  };

  const chosen = TOLD_CALLS.filter(({ group }) => !values.group || group === values.group);
  const calls = values.long ? longCalls(chosen) : chosen;
  for (let run = 1; run <= Number(values.runs); run++) {
    const verdicts: Awaited<ReturnType<typeof judge>> = [];
    for (let at = 0; at < calls.length; at += 8) {
      meter.allow();
      verdicts.push(...(await Promise.all(calls.slice(at, at + 8).map(judge))).flat());
    }
    const wrong = { hidden: 0, repeated: 0, "no verdict": 0 };
    for (const { call, answer, told } of verdicts) {
      const heard = wasTold(answer.how);
      const fault =
        told === undefined
          ? "no verdict"
          : told === heard
            ? undefined
            : told
              ? "hidden"
              : "repeated";
      if (fault) wrong[fault]++;
      if (fault || values.verbose)
        console.log(`  ${fault?.toUpperCase() ?? "ok"} ${call.id}, ${answer.how}: ${answer.text}`);
    }
    const heard = verdicts.filter(({ answer }) => wasTold(answer.how)).length;
    console.log(
      `Run ${run}: hid ${wrong.hidden} of ${verdicts.length - heard} answers never told; repeated ${wrong.repeated} of ${heard} told; ${wrong["no verdict"]} without a verdict`,
    );
  }
  console.log(`Cost: $${meter.usd.toFixed(3)}`);
}
