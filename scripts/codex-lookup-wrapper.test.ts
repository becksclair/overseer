import { describe, expect, test } from "bun:test";
import {
  cachedPlugins,
  launcherScript,
  lookupOverrides,
  withoutThreadMcpServers,
} from "./codex-lookup-wrapper.ts";

const tool = (connector: string, app: string, name: string, readOnly: boolean) => ({
  connector_id: connector,
  connector_name: app,
  tool: { name, title: name.split(".").at(-1), annotations: { readOnlyHint: readOnly } },
});

describe("codexo", () => {
  test("only the look-up apps' read-only tools stay on", () => {
    const overrides = lookupOverrides(
      [
        tool("connector_gmail", "Gmail", "gmail.search_emails", true),
        tool("connector_gmail", "Gmail", "gmail.send_email", false),
        tool("connector_sites", "Sites", "sites.list_sites", true),
      ],
      { mcp_servers: { browse: {} } },
      ["gmail@openai-curated", "computer-use@openai-bundled"],
      ["Gmail"],
    );
    expect(overrides).toContain("apps._default.enabled=false");
    const gmail = overrides.find((override) => override.startsWith("apps.connector_gmail="))!;
    expect(gmail).toContain('"gmail.search_emails"={enabled=true}');
    expect(gmail).toContain("default_tools_enabled=false");
    expect(gmail).not.toContain("send_email");
    expect(overrides.some((override) => override.includes("connector_sites"))).toBeFalse();
    expect(overrides).toContain("mcp_servers.browse.enabled=false");
    expect(overrides).toContain("plugins._default.enabled=false");
    expect(overrides).toContain("plugins.gmail@openai-curated.enabled=true");
    expect(overrides).toContain("plugins.computer-use@openai-bundled.enabled=false");
    expect(overrides).toContain('web_search="disabled"');
  });

  test("a stray file in the plugin cache does not hide the installed plugins", async () => {
    const dir = `${import.meta.dir}/../.overseer/codexo-plugins-${process.pid}`;
    await Bun.$`mkdir -p ${dir}/openai-bundled/computer-use ${dir}/openai-curated-remote/gmail`;
    try {
      await Bun.write(`${dir}/.DS_Store`, "");
      await Bun.write(`${dir}/openai-bundled/.DS_Store`, "");
      await Bun.$`ln -s ${dir}/openai-bundled/computer-use ${dir}/openai-bundled/linked`;
      expect(cachedPlugins(dir).toSorted()).toEqual([
        "computer-use@openai-bundled",
        "gmail@openai-curated",
        "gmail@openai-curated-remote",
        "linked@openai-bundled",
      ]);
      expect(cachedPlugins(`${dir}/missing`)).toEqual([]);
    } finally {
      await Bun.$`rm -rf ${dir}`;
    }
  });

  test("a name that cannot be a config key stops the launcher being written", () => {
    const gmail = [tool("connector_gmail", "Gmail", "gmail.search_emails", true)];
    expect(() =>
      lookupOverrides(gmail, { mcp_servers: { "mail.sender": {} } }, [], ["Gmail"]),
    ).toThrow("mail.sender");
    expect(() => lookupOverrides(gmail, {}, ["send.mail@market"], ["Gmail"])).toThrow("send.mail");
  });

  test("a look-up app missing from the tool cache is an error, not a silent gap", () => {
    expect(() => lookupOverrides([], {}, [], ["Gmail"])).toThrow("Gmail");
  });

  test("the MCP servers a thread brings are dropped, the rest of its config kept", () => {
    const line = JSON.stringify({
      id: 3,
      method: "thread/start",
      params: {
        config: {
          "mcp_servers.t3-code": { url: "http://127.0.0.1:3773/mcp" },
          "mcp_servers.t3-code.env.T3CODE_THREAD_ID": "thread-1",
          mcp_servers: { other: { url: "http://example.test" } },
          "tools.update_plan.enabled": true,
        },
        cwd: "/tmp",
      },
    });
    expect(JSON.parse(withoutThreadMcpServers(line)!)).toEqual({
      id: 3,
      method: "thread/start",
      params: { config: { "tools.update_plan.enabled": true }, cwd: "/tmp" },
    });
    expect(
      withoutThreadMcpServers('{"id":4,"method":"turn/start","params":{"threadId":"t"}}'),
    ).toBe('{"id":4,"method":"turn/start","params":{"threadId":"t"}}');
    expect(withoutThreadMcpServers("not json")).toBeUndefined();
  });

  test("the launcher filters app-server input and passes other commands through", async () => {
    const dir = `${import.meta.dir}/../.overseer/codexo-test-${process.pid}`;
    await Bun.$`mkdir -p ${dir}`;
    try {
      // A stand-in Codex that echoes its arguments and the input it receives.
      await Bun.write(
        `${dir}/codex`,
        `#!/bin/sh\necho "args: $*"\n[ "$1" = app-server ] && exec cat\nexit 0\n`,
      );
      await Bun.$`chmod +x ${dir}/codex`;
      await Bun.write(
        `${dir}/codexo`,
        launcherScript(process.execPath, `${dir}/codex`, ['web_search="disabled"']),
      );
      await Bun.$`chmod +x ${dir}/codexo`;
      expect(await Bun.$`${dir}/codexo --version`.text()).toBe("args: --version\n");
      const input = [
        JSON.stringify({
          id: 1,
          method: "thread/start",
          params: { config: { "mcp_servers.t3-code": {} } },
        }),
        "garbage",
        JSON.stringify({ id: 2, method: "turn/start", params: {} }),
        "",
      ].join("\n");
      const run = Bun.spawn([`${dir}/codexo`, "app-server"], {
        stdin: new TextEncoder().encode(input),
        stdout: "pipe",
      });
      const output = await new Response(run.stdout).text();
      expect(output).toBe(
        [
          'args: app-server -c web_search="disabled"',
          JSON.stringify({ id: 1, method: "thread/start", params: { config: {} } }),
          JSON.stringify({ id: 2, method: "turn/start", params: {} }),
          "",
        ].join("\n"),
      );
    } finally {
      await Bun.$`rm -rf ${dir}`;
    }
  });
});
