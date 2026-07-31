const directory = process.env.OVERSEER_PROJECT_DIR ?? "/home/bex/projects/overseer";
const baseUrl = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
const statePath = `${directory}/.overseer/operator.json`;

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { "x-opencode-directory": directory },
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await response.json()) as T;
  if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(body)}`);
  return body;
}

const operator = JSON.parse(await Bun.file(statePath).text()) as { sessionID: string };
const before = await get<{ id: string; model?: unknown }>(`/session/${operator.sessionID}`);
const beforeSessions = await get<Array<{ id: string }>>("/session?limit=100");
const health = await get<{ healthy: boolean; version: string }>("/global/health");

console.log(
  JSON.stringify(
    {
      pass: health.healthy && health.version === "1.18.10" && before.id === operator.sessionID,
      serverVersion: health.version,
      stableSessionID: before.id === operator.sessionID,
      sessionID: operator.sessionID,
      sessionCount: beforeSessions.length,
      model: before.model,
      note: "Run after systemctl --user restart opencode-web.service; this observation intentionally avoids creating or prompting a thread.",
    },
    null,
    2,
  ),
);
