/** Run only inside the worktree's Sky Box test guest. Real app, simulated peer and physical devices. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { installMainStandIns, installPageStandIns } from "../desktop-qa/camera.mjs";

const share = "/Volumes/My Shared Files/stage/camera-sim";
const key = process.argv.find((arg) => arg.startsWith("--take="))?.slice(7);
assert(key && /^[a-f0-9]{64}$/.test(key), "Use the --take flag printed by stage.py");
const inputs = join(share, key);
const digest = (data) => createHash("sha256").update(data).digest("hex");
const preroll = 3500;
const stamped = !process.argv.includes("--no-stamp");

async function install({ app, page, selectQaSession }, home) {
  const paths = await app.evaluate(({ app: application }) => [
    process.env.HOME,
    process.getBuiltinModule("node:os").homedir(),
    application.getPath("userData"),
  ]);
  assert.deepEqual(paths, [home, home, join(home, "profile")]);
  await app.evaluate(installMainStandIns);
  await app.evaluate(({ ipcMain }) => {
    // The usual scripted mic flag also disables shared-camera IPC. Supply only silent audio here.
    ipcMain.removeHandler("microphone-access");
    ipcMain.handle("microphone-access", () => ({ granted: true, synthetic: true }));
    const previous = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input.url ?? input);
      if (url.pathname === "/v1/camera/control")
        return Promise.resolve(Response.json({ allowed: true }));
      return previous(input, init);
    };
  });
  await page.addInitScript(installPageStandIns, 30);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw Error("No device capture in simulator");
    };
  });
  await page.reload();
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await selectQaSession(page, true);
  const reference = await readFile(join(inputs, "enroll.jpg"));
  assert(
    await page.evaluate(async (bytes) => {
      await import("../../dist/desktop-qa/sim-enroll.js");
      return window.enrollRenderedOwner(bytes);
    }, Array.from(reference)),
  );
}

export async function start() {
  assert(
    process.env.SKY_BOX === "1" && process.env.SKY_BOX_RUN_ID && process.platform === "darwin",
  );
  assert.equal(
    execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], { encoding: "utf8" }).trim(),
    "1",
  );
  const parent = await mkdtemp(join(homedir(), "sim-"));
  const clean = () => rm(parent, { recursive: true, force: true });
  try {
    return await launch(parent, clean);
  } catch (error) {
    await clean();
    throw error;
  }
}

async function launch(parent, clean) {
  await mkdir("test-results", { recursive: true });
  const scene = join(inputs, "scene.json");
  const manifest = await readFile(scene);
  assert.equal(digest(manifest), key, "Wrong Blender take");
  const { fps, frames, enrollment_sha256, python_sha256 } = JSON.parse(manifest);
  assert.equal(digest(await readFile(join(inputs, "enroll.jpg"))), enrollment_sha256);
  await writeFile("test-results/scene.json", manifest);
  assert(/^[a-f0-9]{64}$/.test(python_sha256));
  const runtime = join(share, python_sha256 + ".tar");
  assert.equal(digest(await readFile(runtime)), python_sha256, "Unexpected guest Python archive");
  execFileSync("/usr/bin/tar", ["-xf", runtime, "-C", parent]);
  const server = spawn(
    join(parent, "python/bin/python3.12"),
    [
      "-IB",
      resolve("scripts/camera-sim/sim.py"),
      scene,
      "--home-parent",
      parent,
      "--preload",
      ...(stamped ? ["--stamp"] : []),
      "--preroll-ms",
      String(preroll),
      "--magnification",
      process.argv.find((a) => a.startsWith("--zoom="))?.slice(7) ?? "1",
    ],
    {
      env: { HOME: parent, PATH: "/usr/bin:/bin", OPENBLAS_NUM_THREADS: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exited = once(server, "exit");
  const lines = createInterface({ input: server.stdout });
  const stop = async () => {
    if (server.exitCode === null && !server.signalCode) server.kill("SIGTERM");
    const [code] = await exited;
    assert.equal(code, 0, "Camera simulator failed");
  };
  try {
    const [ready] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(180000) }),
      exited.then(() => {
        throw Error("Simulation process exited early");
      }),
    ]);
    const { home, socket, truth, events } = JSON.parse(ready);
    assert.equal(dirname(home), parent);
    assert.equal(socket, join(home, ".config/cam-kontrol/camera.sock"));
    assert((await stat(socket)).isSocket());
    return {
      home,
      async dispose() {
        try {
          await stop();
        } finally {
          await clean();
        }
      },
      async run(context) {
        const { page } = context;
        await install(context, home);
        const voice = page.locator("#start-session");
        await voice.click();
        await page.waitForFunction(() =>
          document.querySelector("#start-session")?.textContent?.includes("End voice"),
        );
        await page.locator("#camera-source").selectOption("shared", { force: true });
        await page.locator("#camera-toggle").click();
        await page.waitForFunction(
          () => document.querySelector("#camera-preview").videoWidth > 0,
          undefined,
          { timeout: 10000 },
        );
        const preview = page.locator(".camera-viewport").first();
        await page.evaluate((withStamp) => {
          const video = document.querySelector("#camera-preview");
          const mark = video.parentElement.querySelector(".owner-mark");
          const canvas = document.createElement("canvas");
          canvas.width = 256;
          canvas.height = 8;
          const reader = canvas.getContext("2d", { willReadFrequently: true });
          function readSequence() {
            reader.drawImage(video, 0, 0, 256, 8, 0, 0, 256, 8);
            const pixels = reader.getImageData(0, 4, 256, 1).data;
            const bytes = [0, 0, 0, 0];
            for (let i = 0; i < 32; i++) {
              const luma = pixels[(8 * i + 4) * 4];
              if (luma > 64 && luma < 192) return null;
              bytes[i >> 3] = bytes[i >> 3] * 2 + Number(luma >= 192);
            }
            if ((bytes[0] + bytes[1] + bytes[2]) % 256 !== bytes[3]) return null;
            return bytes[0] * 65536 + bytes[1] * 256 + bytes[2] || null;
          }
          window.drawn = [];
          function sample() {
            const v = video.getBoundingClientRect(),
              m = mark.querySelector("svg").getBoundingClientRect();
            const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight);
            const x =
              (m.left + m.width / 2 - v.left - v.width / 2) / (video.videoWidth * scale) + 0.5;
            const y =
              (m.top + m.height / 2 - v.top - v.height / 2) / (video.videoHeight * scale) + 0.5;
            window.drawn.push({
              at: Date.now(),
              seq: withStamp ? readSequence() : null,
              side: m.width / scale,
              visible: !mark.hidden,
              x,
              y,
              dim: mark.classList.contains("owner-mark--unsure"),
            });
            window.sampler = requestAnimationFrame(sample);
          }
          sample();
        }, stamped);
        await delay(preroll - 600);
        await preview.screenshot({ path: "test-results/acquisition.png" });
        await delay(1200 + (1000 * frames.length) / fps);
        const drawn = await page.evaluate(() => {
          cancelAnimationFrame(window.sampler);
          return window.drawn;
        });
        await voice.click();
        await page.waitForFunction(() =>
          document.querySelector("#start-session")?.textContent?.includes("Start voice"),
        );
        await delay(300);
        await stop();
        await copyFile(truth, "test-results/exposures.jsonl");
        await copyFile(events, "test-results/motors.jsonl");
        await writeFile("test-results/preview.json", JSON.stringify({ key, stamped, drawn }));
        if (stamped)
          assert(
            drawn.some((frame) => frame.seq),
            "No exposure matched the rendered preview",
          );
        assert(
          drawn.some((frame) => frame.visible),
          "The rendered owner was never marked",
        );
        const commands = (await readFile(events, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        for (const action of ["begin", "aim", "end"])
          assert(
            commands.some((e) => e.action === action && e.ok),
            "Missing successful " + action,
          );
      },
    };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
