import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exchange } from "../../apps/control/src/sky-cua-client.ts";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const runtime = "bin/runtimes/darwin-arm64/";
const serviceApp = runtime + "Sky CUA Service.app";
const serviceBinary = serviceApp + "/Contents/MacOS/sky-cua-service";

// The pin comes from the independently verified archive, never the guest's own installation.
export async function verifySkyPackage(client: string, pin: string) {
  const launcher = await realpath(client);
  const root = dirname(dirname(launcher));
  const manifest = await readFile(join(root, "RELEASE.json"));
  if (launcher !== join(root, "bin/sky-cua-client") || digest(manifest) !== pin)
    throw new Error("Sky CUA does not match the provisioned distribution");
  const { version, target, sha256, product, schema_version } = JSON.parse(manifest.toString());
  if (
    product !== "sky-cua" ||
    schema_version !== 1 ||
    target !== "darwin-arm64" ||
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+$/u.test(version) ||
    !sha256
  )
    throw new Error("Expected a standalone Darwin Sky CUA manifest");
  const files = [
    "bin/sky-cua-client",
    "bin/sky-cua-service",
    runtime + "sky-cua-client",
    serviceBinary,
    serviceApp + "/Contents/Info.plist",
    serviceApp + "/Contents/_CodeSignature/CodeResources",
  ];
  for (const name of files) {
    const file = join(root, name);
    if ((await realpath(file)) !== file || digest(await readFile(file)) !== sha256[name])
      throw new Error("Sky CUA launcher, binary or bundle differs from its manifest");
  }

  const app = join(root, serviceApp);
  const signature = Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", app], {
    stderr: "pipe",
  });
  const details = Bun.spawnSync(["/usr/bin/codesign", "--display", "--verbose=3", app], {
    stderr: "pipe",
  });
  const cdHash = /^CDHash=([a-f0-9]{40})$/mu.exec(details.stderr.toString())?.[1];
  if (!signature.success || !details.success || !cdHash)
    throw new Error("Cannot verify Sky CUA Service signature");
  return {
    servicePath: join(root, serviceBinary),
    identity: {
      version,
      target,
      manifestSha256: pin,
      clientSha256: String(sha256[runtime + "sky-cua-client"]),
      serviceSha256: String(sha256[serviceBinary]),
      cdHash,
    },
  };
}

// The daemon's health version identifies its protocol implementation, not its release.
// Bind the process path and the *loaded* code directory to the socket's audit token.
// This works even if a different binary has replaced the one on disk.
export function socketPeer(endpoint: string) {
  if (process.platform !== "darwin") throw new Error("Sky CUA peer identity requires macOS");
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    socket: { args: ["i32", "i32", "i32"], returns: "i32" },
    connect: { args: ["i32", "ptr", "u32"], returns: "i32" },
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
    proc_pidpath_audittoken: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    csops_audittoken: { args: ["i32", "u32", "ptr", "usize", "ptr"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  const api = lib.symbols;
  const fd = api.socket(1, 1, 0); // AF_UNIX, SOCK_STREAM
  try {
    const address = Buffer.alloc(106); // Darwin sockaddr_un
    address[0] = address.length;
    address[1] = 1;
    const token = new Uint32Array(8);
    const length = new Uint32Array([token.byteLength]);
    const path = Buffer.alloc(4096);
    const cdHash = Buffer.alloc(20);
    const encoded = Buffer.from(endpoint);
    if (
      fd < 0 ||
      encoded.includes(0) ||
      encoded.length >= address.length - 2 ||
      encoded.copy(address, 2) !== encoded.length ||
      api.connect(fd, address, address.length) !== 0 ||
      api.getsockopt(fd, 0, 6, token, length) !== 0 ||
      length[0] !== token.byteLength || // SOL_LOCAL, LOCAL_PEERTOKEN
      api.proc_pidpath_audittoken(token, path, path.length) <= 0 ||
      api.csops_audittoken(token[5]!, 5, cdHash, cdHash.length, token) !== 0
    )
      // CS_OPS_CDHASH
      throw new Error("Cannot establish the Sky CUA socket peer");
    return {
      path: path.toString("utf8", 0, path.indexOf(0)),
      pid: token[5]!,
      generation: token[7]!,
      cdHash: cdHash.toString("hex"),
    };
  } finally {
    if (fd >= 0) api.close(fd);
    lib.close();
  }
}

const required = [
  "appshot_capture.v1",
  "mac.appshot",
  "mac.list_windows",
  "mac.press",
  "mac.perform_action",
  "mac.set_value",
  "mac.drag",
  "turn.cancel",
];
type Distribution = Awaited<ReturnType<typeof verifySkyPackage>>;

export async function verifySkyService(endpoint: string, distribution: Distribution) {
  const { servicePath, identity } = distribution;
  const { pid, generation } = socketPeer(endpoint);
  function checkPeer() {
    const peer = socketPeer(endpoint);
    if (
      peer.pid !== pid ||
      peer.generation !== generation ||
      peer.path !== servicePath ||
      peer.cdHash !== identity.cdHash
    )
      throw new Error("Sky CUA peer changed or is not the verified service");
  }
  checkPeer();
  const response = (await exchange(
    endpoint,
    { type: "health" },
    AbortSignal.timeout(3000),
  )) as Record<string, unknown>;
  checkPeer();
  const capabilities = response?.capabilities;
  if (
    response?.type !== "health" ||
    response.ok !== true ||
    response.protocol_version !== 1 ||
    response.service_socket !== endpoint ||
    !Array.isArray(capabilities) ||
    !required.every((c) => capabilities.includes(c))
  )
    throw new Error("Sky CUA service lacks required Mac capabilities or has the wrong socket");
  return {
    endpoint,
    receipt: {
      ...identity,
      pid,
      generation,
      capabilities: capabilities.filter(
        (c): c is string =>
          typeof c === "string" && (/^mac\.[a-z_]+(?:\.v\d+)?$/u.test(c) || required.includes(c)),
      ),
    },
    recheck: checkPeer,
  };
}

// Removing a socket doesn't stop the singleton behind it. The harness launches one
// in a fresh home per take. Never signal the service used by the normal client.
export async function stopGuestService(
  service: Awaited<ReturnType<typeof verifySkyService>>,
  home: string,
) {
  const { pid } = service.receipt;
  if (
    !/^\/private\/tmp\/ovj-[a-zA-Z0-9_-]+$/u.test(home) ||
    service.endpoint !== join(home, ".cache/sky-cua/service.sock") ||
    pid <= 1 ||
    pid === process.pid
  )
    throw new Error("Not a private harness service");
  // No yield between checking the socket, generation and loaded code and sending TERM.
  service.recheck();
  process.kill(pid, "SIGTERM");
  const deadline = performance.now() + 3000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (performance.now() >= deadline) throw new Error("Private Sky CUA service did not exit");
    await Bun.sleep(25);
  }
}
