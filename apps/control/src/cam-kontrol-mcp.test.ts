import { expect, mock, test } from "bun:test";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { preferLocalCamKontrol } from "./cam-kontrol-mcp.ts";
import { makeCall } from "./portable-mcp-call.ts";
import { createMcpEventsFetch } from "./portable-mcp-events.ts";

const unixTest = test.skipIf(process.platform !== "darwin" && process.platform !== "linux");
const id = { plugin: "cam-kontrol", server: "camera" };
const target = {
  type: "streamable-http",
  url: "https://camera.heliasar.com/mcp",
  headers: {},
  oauth: { type: "oauth" },
} as const;

const initialize = {
  method: "POST",
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "overseerd", version: "1" },
    },
  }),
};
const move = {
  method: "POST",
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "nudge" },
  }),
};

async function withSocket(
  handler: (request: Request) => Promise<Response> | Response,
  run: (home: string, dir: string, socket: string) => Promise<void>,
) {
  // Use a short path to stay under Darwin's sockaddr_un limit.
  const home = mkdtempSync("/tmp/ov-mcp-");
  const dir = join(home, ".config", "cam-kontrol");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const unix = join(dir, "mcp.sock");
  const server = Bun.serve({ unix, fetch: handler });
  try {
    chmodSync(unix, 0o600);
    await run(home, dir, unix);
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

unixTest("the MCP SDK sends an authenticated camera call to the private socket", async () => {
  const received: unknown[] = [];
  const rpc = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "camera_status" },
  } as const;
  await withSocket(
    async (req) => {
      received.push([req.method, req.url, req.headers.get("authorization"), await req.json()]);
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [] } });
    },
    async (home) => {
      const remote = mock(async () => new Response("unexpected", { status: 500 }));
      const transport = new StreamableHTTPClientTransport(new URL(target.url), {
        requestInit: { headers: { authorization: "Bearer dummy" } },
        fetch: createMcpEventsFetch({
          baseFetch: preferLocalCamKontrol(id, target, remote, home),
          timeoutMs: GIVE_UP_MS,
          onEventsCapability: () => {},
        }),
      });
      await transport.start();
      try {
        await transport.send(rpc);
      } finally {
        await transport.close();
      }
      expect(received).toEqual([["POST", "http://camera.heliasar.com/mcp", "Bearer dummy", rpc]]);
      expect(remote).not.toHaveBeenCalled();
    },
  );
});

unixTest("a cancelled call leaves the socket to the others", async () => {
  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<Response>();
  let calls = 0;
  await withSocket(
    () => {
      calls += 1;
      if (calls !== 2) return new Response("local");
      asked.resolve();
      return answered.promise;
    },
    async (home) => {
      const remote = mock(async () => new Response("remote"));
      const route = preferLocalCamKontrol(id, target, remote, home);
      await route(target.url, initialize);
      const cancelled = new AbortController();
      const cut = route(target.url, { ...move, signal: cancelled.signal });
      cut.catch(() => {});
      await asked.promise;
      cancelled.abort(new Error("No longer needed"));
      await expect(cut).rejects.toThrow("No longer needed");
      expect(await (await route(target.url, move)).text()).toBe("local");
      expect(calls).toBe(3);
      expect(remote).not.toHaveBeenCalled();
      answered.resolve(new Response("too late"));
    },
  );
});

unixTest(
  "the camera does not move once the job was stopped while its socket is looked up",
  async () => {
    const local = mock(() => new Response("local"));
    await withSocket(local, async (home) => {
      const remote = mock(async () => new Response("remote"));
      const route = preferLocalCamKontrol(id, target, remote, home);
      let isStopped = false;
      const moving = makeCall(
        async () => {
          const answer = route(target.url, move);
          isStopped = true;
          return answer;
        },
        undefined,
        () => isStopped,
      );
      await expect(moving).rejects.toThrow("stopped first");
      expect(local).not.toHaveBeenCalled();
      // That says nothing about the socket, which other calls still use.
      expect(await (await route(target.url, move)).text()).toBe("local");
      expect(remote).not.toHaveBeenCalled();
    });
  },
);

unixTest("only the exact OAuth camera MCP endpoint uses the socket", async () => {
  const local = mock(() => new Response("local"));
  const remote = mock(async () => new Response("remote"));
  await withSocket(local, async (home) => {
    expect(preferLocalCamKontrol({ ...id, plugin: "other" }, target, remote, home)).toBe(remote);
    expect(preferLocalCamKontrol({ ...id, server: "other" }, target, remote, home)).toBe(remote);
    expect(preferLocalCamKontrol(id, { ...target, url: target.url + "/" }, remote, home)).toBe(
      remote,
    );
    expect(preferLocalCamKontrol(id, { ...target, oauth: undefined }, remote, home)).toBe(remote);
    const route = preferLocalCamKontrol(id, target, remote, home);
    const discovery = "https://camera.heliasar.com/.well-known/oauth-protected-resource/mcp";
    await route(discovery);
    expect(remote).toHaveBeenCalledWith(discovery, undefined);
    expect(local).not.toHaveBeenCalled();
  });
});

unixTest("an unsafe socket or directory uses HTTPS for new sessions", async () => {
  const local = mock(() => new Response("local"));
  const remote = mock(async () => new Response("remote"));
  await withSocket(local, async (home, dir, socket) => {
    const send = async () => {
      const route = preferLocalCamKontrol(id, target, remote, home);
      return (await route(target.url, initialize)).text();
    };
    expect(await send()).toBe("local");
    chmodSync(socket, 0o660);
    expect(await send()).toBe("remote");
    chmodSync(socket, 0o400);
    expect(await send()).toBe("remote");
    chmodSync(socket, 0o600);
    chmodSync(dir, 0o755);
    expect(await send()).toBe("remote");
    chmodSync(dir, 0o700);
    renameSync(dir, dir + "-real");
    symlinkSync(dir + "-real", dir);
    expect(await send()).toBe("remote");
    rmSync(dir);
    renameSync(dir + "-real", dir);
    renameSync(socket, socket + "-real");
    symlinkSync(socket + "-real", socket);
    expect(await send()).toBe("remote");
    rmSync(socket);
    expect(await send()).toBe("remote");
    writeFileSync(socket, "", { mode: 0o600 });
    expect(await send()).toBe("remote");
    expect(local).toHaveBeenCalledTimes(1);
  });
});

unixTest(
  "a missing or untrusted socket pins HTTPS even after the socket becomes available",
  async () => {
    const local = mock(() => new Response("local"));
    const remote = mock(async () => new Response("remote"));
    await withSocket(local, async (home, _dir, socket) => {
      for (const absent of [true, false]) {
        const route = preferLocalCamKontrol(id, target, remote, home);
        if (absent) renameSync(socket, socket + "-away");
        else chmodSync(socket, 0o660);
        expect(await (await route(target.url, initialize)).text()).toBe("remote");
        if (absent) renameSync(socket + "-away", socket);
        else chmodSync(socket, 0o600);
        expect(await (await route(target.url, move)).text()).toBe("remote");
      }
      expect(local).not.toHaveBeenCalled();
      expect(remote).toHaveBeenCalledTimes(4);
    });
  },
);

unixTest("a local session stays closed after its socket disappears or loses trust", async () => {
  const local = mock(() => new Response("local"));
  const remote = mock(async () => new Response("remote"));
  await withSocket(local, async (home, _dir, socket) => {
    for (const absent of [true, false]) {
      const route = preferLocalCamKontrol(id, target, remote, home);
      expect(await (await route(target.url, initialize)).text()).toBe("local");
      if (absent) renameSync(socket, socket + "-away");
      else chmodSync(socket, 0o660);
      await expect(route(target.url, move)).rejects.toThrow("Reconnect");
      if (absent) renameSync(socket + "-away", socket);
      else chmodSync(socket, 0o600);
      await expect(route(target.url, move)).rejects.toThrow("Reconnect");
    }
    expect(local).toHaveBeenCalledTimes(2);
    expect(remote).not.toHaveBeenCalled();
  });
});

unixTest(
  "a stale socket falls back for initialization only and keeps that session on HTTPS",
  async () => {
    const local = mock(() => new Response("local"));
    const remote = mock(async () => new Response("remote"));
    await withSocket(local, async (home, _dir, socket) => {
      const active = preferLocalCamKontrol(id, target, remote, home);
      expect(await (await active(target.url, initialize)).text()).toBe("local");

      renameSync(socket, socket + "-live");
      const stale = Bun.serve({ unix: socket + "-stale", fetch: local });
      renameSync(socket + "-stale", socket);
      chmodSync(socket, 0o600);
      await stale.stop(true);
      await expect(active(target.url, move)).rejects.toThrow("Reconnect");
      const late = preferLocalCamKontrol(id, target, remote, home);
      await expect(late(target.url, move)).rejects.toThrow();
      expect(remote).not.toHaveBeenCalled();

      const reconnect = preferLocalCamKontrol(id, target, remote, home);
      expect(await (await reconnect(target.url, initialize)).text()).toBe("remote");
      expect(remote).toHaveBeenCalledWith(target.url, initialize);
      renameSync(socket + "-live", socket);
      expect(await (await reconnect(target.url, move)).text()).toBe("remote");
      expect(remote).toHaveBeenCalledTimes(2);
      expect(local).toHaveBeenCalledTimes(1);
    });
  },
);

unixTest("a failed or redirected local move is never replayed", async () => {
  const remote = mock(async () => new Response("remote"));
  let calls = 0;
  await withSocket(
    () =>
      ++calls === 1 ? new Response(null, { status: 503 }) : Response.redirect(target.url, 307),
    async (home) => {
      const route = preferLocalCamKontrol(id, target, remote, home);
      const send = () => route(target.url, move);
      expect((await send()).status).toBe(503);
      await expect(send()).rejects.toThrow();
      expect(calls).toBe(2);
      expect(remote).not.toHaveBeenCalled();
    },
  );
});
