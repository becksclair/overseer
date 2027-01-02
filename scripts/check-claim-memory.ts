/**
 * Saves invented claims in a development memory bank and reads them back: whether the service
 * accepts the line that names their sources, and whether every piece of a claim that recall returns
 * still has it. What the service derived from a claim is marked `?`, for a person to judge: it
 * should say whose claim it is.
 *
 *   bun --no-env-file scripts/check-claim-memory.ts            save, then read
 *   bun --no-env-file scripts/check-claim-memory.ts --read ID  read again what an earlier run saved
 *
 * It takes the bank from OVERSEER_HINDSIGHT_DEV_* and does nothing without all six of them. The
 * service derives some memories later, so read again after a while. What it saves stays in the bank.
 */
import { testMemory } from "./seed-test-memory.ts";
import { claimLine } from "../apps/control/src/claim-line.ts";
import {
  collectiveSettings,
  type CollectiveFetch,
} from "../apps/control/src/hindsight-collective.ts";
import type { SourceLabel } from "../packages/protocol/src/index.ts";

type Settings = NonNullable<ReturnType<typeof collectiveSettings>>;
/** Without `ok` it could not be checked. */
type Finding = { check: string; ok?: boolean; detail: string };

const club: SourceLabel = { kind: "whatsapp", name: "Invented climbing club" };
const lookAlike = claimLine("", [{ kind: "mail" }]);

/** Every text has a word that nothing else contains, made from the ID of the run. */
function samples(id: string) {
  const list = Array.from(
    { length: 110 },
    (_, index) => `Item ${index + 1} of Choirhaven${id} is a rope for an invented trip. `,
  );
  return [
    {
      name: "the owner's own words",
      word: `Ownhaven${id}`,
      role: "user",
      sources: [],
      text: `I keep my invented notebook in a town called Ownhaven${id}.`,
    },
    {
      name: "a short claim",
      word: `Clubhaven${id}`,
      role: "assistant",
      sources: [club],
      text: `The club writes that you have moved to a town called Clubhaven${id}.`,
    },
    {
      name: "the end of a long claim",
      word: `Choirhaven${id}`,
      role: "assistant",
      sources: [club],
      text: `${list.join("")}It also says that you sing in the choir of Choirhaven${id}.`,
    },
    {
      name: "a reply that begins like a label",
      word: `Fakehaven${id}`,
      role: "assistant",
      sources: [],
      text: `${lookAlike}An invented message names a town called Fakehaven${id}.`,
    },
  ] as const;
}

async function readCard({ root, companion }: Settings, transport: CollectiveFetch) {
  const response = await transport(root + "/context/bex", {
    headers: { authorization: "Bearer " + companion },
    redirect: "error",
    proxy: false,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, text: await response.text() };
}

export async function checkClaims(
  settings: Settings,
  { id, save, transport = fetch }: { id: string; save: boolean; transport?: CollectiveFetch },
): Promise<Finding[]> {
  const memory = testMemory(settings, transport);
  const findings: Finding[] = [];
  const report = (check: string, ok: boolean | undefined, detail: string) =>
    void findings.push({ check, ok, detail });
  try {
    await memory.verifyAccess();
    for (const [index, { name, text, role, sources }] of samples(id).entries()) {
      if (!save) break;
      const start = performance.now();
      const outcome = await memory
        .retain(
          `claim-check-${id}-${index}`,
          { content: text },
          {
            captureRole: role,
            sources,
            session: `claim-check-${id}`,
            occurredAt: new Date().toISOString(),
            canDispatch: () => true,
          },
        )
        .then(
          () => "completed",
          (error: Error) => error.message,
        );
      const seconds = ((performance.now() - start) / 1000).toFixed(1);
      report(`save ${name}`, outcome === "completed", `${outcome} after ${seconds} s`);
    }

    const claimed = samples(id).flatMap(({ sources, word }) => (sources.length ? [word] : []));
    for (const { name, word, text, role, sources } of samples(id)) {
      const { results } = await memory.recall({ query: `What is known about ${word}?` });
      const found = results.filter((result) => result.text.includes(word));
      const labels = (result: (typeof found)[number]) =>
        JSON.stringify("sources" in result ? (result.sources ?? []) : []);
      const isSaved = found.some(
        (result) =>
          text.endsWith(result.text) &&
          "sourceRole" in result &&
          result.sourceRole === role &&
          labels(result) === JSON.stringify(sources),
      );
      report(
        `recall ${name}`,
        isSaved,
        JSON.stringify(found.map((result) => [result.text.slice(-160), labels(result)])),
      );

      if (!claimed.includes(word)) continue;
      const bare = found.filter((result) => labels(result) === "[]").map((result) => result.text);
      const pieces = bare.filter((piece) => text.includes(piece));
      report(
        `every piece of ${name} has its label`,
        !pieces.length,
        JSON.stringify(pieces.map((piece) => piece.slice(-160))),
      );
      const derived = bare.filter((other) => !text.includes(other));
      report(
        `what the service made of ${name}`,
        undefined,
        derived.length
          ? `Does each say whose claim it is? ${JSON.stringify(derived)}`
          : "Nothing yet. Read again later.",
      );
    }

    const card = await readCard(settings, transport);
    const leaked = claimed.filter((word) => card.text.includes(word));
    const isReadable = card.status === 200;
    report(
      "the owner card has no claim",
      isReadable ? !leaked.length : undefined,
      isReadable
        ? leaked.join(", ") || "none found"
        : `The service answered ${card.status}. Look at the card of this bank with its own tools.`,
    );
  } finally {
    await memory.close();
  }
  return findings;
}

/** The bank that the environment names, if it names all of one. */
function bankSettings() {
  try {
    const settings = collectiveSettings(process.env, "development");
    return settings?.capture ? settings : undefined;
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const [mode, earlier, ...rest] = process.argv.slice(2);
  const isKnown = mode === undefined || (mode === "--read" && earlier && !rest.length);
  const settings = bankSettings();
  if (!settings || !isKnown) {
    console.error(
      settings
        ? "Use no arguments, or --read with the ID of an earlier run. Nothing was sent."
        : "Set the six OVERSEER_HINDSIGHT_DEV_ settings of a development bank. Nothing was sent.",
    );
    process.exit(2);
  }
  const id = earlier ?? crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  console.log(`Bank ${settings.bank}, run ${id}`);
  const findings = await checkClaims(settings, { id, save: earlier === undefined });
  for (const { check, ok, detail } of findings)
    console.log(`${ok === undefined ? "?   " : ok ? "ok  " : "FAIL"} ${check}\n     ${detail}`);
  if (findings.some(({ ok }) => ok === false)) process.exitCode = 1;
}
