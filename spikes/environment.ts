const commands = [
  ["bun", ["--version"]],
  ["opencode", ["--version"]],
  ["adb", ["version"]],
  ["java", ["-version"]],
] as const;

const results = await Promise.all(
  commands.map(async ([command, args]) => {
    const process = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    return { command, exitCode, output: `${stdout}${stderr}`.trim().split("\n")[0] };
  }),
);

const endpoint = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
let server: unknown;
try {
  const response = await fetch(`${endpoint}/global/health`, { signal: AbortSignal.timeout(5_000) });
  server = { status: response.status, body: await response.json() };
} catch (error) {
  server = { error: error instanceof Error ? error.message : String(error) };
}

console.log(
  JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      project: process.cwd(),
      commands: results,
      server,
      credentialsPresent: {
        openai: Boolean(process.env.OPENAI_API_KEY),
        gemini: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY),
      },
    },
    null,
    2,
  ),
);
