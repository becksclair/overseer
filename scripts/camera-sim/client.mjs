import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [src, home, nonce] = process.argv.slice(2);
assert.ok(home && nonce);
assert.equal(homedir(), home);
assert.equal(process.env.HOME, home);
assert.equal(readFileSync(join(home, "test-nonce"), "utf8"), nonce);
assert.ok(statSync(join(home, ".config/cam-kontrol/camera.sock")).isSocket());
const load = (name) => import(pathToFileURL(join(src, name)).href);
const { activeShare, requestCamera } = await load("cam-kontrol.ts");
const { cameraStream } = await load("cam-kontrol-stream.ts");
const session = await activeShare();
assert.ok(session);
const stream = cameraStream(session);
const read = async () => {
  const view = await stream.read();
  assert.ok(view.jpeg instanceof Uint8Array);
  assert.ok(Number.isFinite(view.capturedAtMs));
  assert.equal(stream.activeShare(), session);
  return view;
};
const follow = (action, data = {}) => requestCamera({ op: "follow", session, action, ...data });
try {
  const first = await read();
  const begin = await follow("begin");
  assert.ok(begin.ok && begin.follow);
  assert.equal(begin.magnification, 1.5);
  const lease = { follow: begin.follow };
  const aim = await follow("aim", { ...lease, pan: "7.250", tilt: "-3.000" });
  assert.ok(aim.ok && aim.pan_age_ms >= 0 && aim.tilt_age_ms >= 0);
  const second = await read();
  assert.ok(second.sequence > first.sequence);
  assert.ok((await follow("end", lease)).ok);
  assert.equal((await follow("aim", lease)).ok, false);
  console.log(
    JSON.stringify([first, second].map((v) => ({ seq: v.sequence, bytes: v.jpeg.length }))),
  );
} finally {
  stream.close();
}
