"""Private Cam Kontrol stand-in for an explicitly selected synthetic scene."""

import argparse
import asyncio
import hashlib
import json
import os
import secrets
import signal
import socket
import tempfile
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from math import copysign, cos, expm1, isfinite, radians, sin, tan
from pathlib import Path

import cv2
import numpy as np

SIZE = (640, 480)
FX = 320 / tan(radians(25.6))
FY = 240 / tan(radians(20.1))
SOCKET = Path(".config/cam-kontrol/camera.sock")


def projection(width, height, fx, fy, pan, tilt, magnification=1):
    """Output pixel centers to neutral source pixel centers, in OpenCV coordinates."""
    p, t = radians(pan), radians(tilt)
    # Columns are right, forward and up in the neutral Blender world.
    axes = np.array(
        [
            [cos(p), -sin(p) * cos(t), sin(p) * sin(t)],
            [sin(p), cos(p) * cos(t), -cos(p) * sin(t)],
            [0, sin(t), cos(t)],
        ]
    )
    x, y = FX * magnification, FY * magnification
    rays = np.array([[1 / x, 0, -319.5 / x], [0, 0, 1], [0, -1 / y, 239.5 / y]])
    image = np.array([[fx, (width - 1) / 2, 0], [0, (height - 1) / 2, -fy], [0, 1, 0]])
    return image @ axes @ rays


def covered(matrix, width, height):
    # The denominator and each homogeneous edge constraint are affine.
    # Testing the four extreme pixel centers certifies every bilinear sample.
    x, y, d = matrix @ np.array([[0, 639, 639, 0], [0, 0, 479, 479], [1] * 4])
    tol = 32 * np.finfo(float).eps * max(width, height)
    return bool(
        np.all(
            (d > 0)
            & (x >= -tol)
            & (x <= (width - 1) * d + tol)
            & (y >= -tol)
            & (y <= (height - 1) * d + tol)
        )
    )


def warp(image, matrix):
    view = cv2.warpPerspective(
        image, matrix, SIZE, flags=cv2.WARP_INVERSE_MAP | cv2.INTER_LINEAR
    )
    a, b, c = matrix[2]
    if c + min(0, 639 * a) + min(0, 479 * b) <= 0:
        # A pinhole alone also projects rays behind the source camera.
        view[a * np.arange(640) + b * np.arange(480)[:, None] + c <= 0] = 0
    return view


def reproject(image, fx, fy, pan, tilt, magnification=1):
    h, w = image.shape[:2]
    return warp(image, projection(w, h, fx, fy, pan, tilt, magnification))


def response(angle, target, dt_ms, tau_ms):
    """Exact solution of da/dt = clip((target-a)/tau, +/-60 degrees/s)."""
    delta = target - angle
    speed = 0.060
    linear = min(dt_ms, max(0, abs(delta) / speed - tau_ms))
    angle += copysign(speed * linear, delta)
    return angle - (target - angle) * expm1(-(dt_ms - linear) / tau_ms)


class Motor:
    def __init__(self, delay, tau, limit):
        self.delay, self.tau, self.limit = delay, tau, limit
        self.pending = deque()
        self.at = self.angle = self.target = self.command = 0.0

    def aim(self, now, value):
        value = max(-self.limit, min(self.limit, value))
        if self.command != value:
            self.command = value
            self.pending.append((now + self.delay, value))

    def advance(self, now):
        if now < self.at:
            raise ValueError("Non-monotonic motor clock")
        while self.pending and self.pending[0][0] <= now:
            due, value = self.pending.popleft()
            self.angle = response(self.angle, self.target, due - self.at, self.tau)
            self.at, self.target = due, value
        self.angle = response(self.angle, self.target, now - self.at, self.tau)
        self.at = now
        return self.angle

    def stop(self, now):
        self.command = self.target = self.advance(now)
        self.pending.clear()


class Camera:
    """One share, with delayed angle samples independent of request and exposure cadence."""

    def __init__(self, magnification=1, sample_ms=35, lag_ms=20, lease_ms=2000):
        self.magnification = magnification
        self.sample_ms, self.lag_ms, self.lease_ms = sample_ms, lag_ms, lease_ms
        self.session = secrets.token_hex(16)
        self.lease = None
        self.expires = 0
        self.pan = Motor(110, 226, 145)
        self.tilt = Motor(80, 222, 55)
        self.samples = deque([(0, 0.0, 0.0)])
        self.move_id = 0

    def position(self, now):
        if self.lease and now >= self.expires:
            self.release(self.expires)
        return self.pan.advance(now), self.tilt.advance(now)

    def release(self, now):
        self.pan.stop(now)
        self.tilt.stop(now)
        self.lease = None

    def advance(self, now):
        # Only the last sample at/before the readback cutoff and newer ones
        # can ever be requested. Jump across idle gaps without a polling task.
        last = max(0, (now - self.lag_ms) // self.sample_ms * self.sample_ms)
        at = max(last, self.samples[-1][0] + self.sample_ms)
        while at <= now:
            self.samples.append((at, *self.position(at)))
            at += self.sample_ms
        while self.samples[0][0] < last:
            self.samples.popleft()
        return self.position(now)

    def moving(self):
        return any(abs(m.angle - m.command) > 0.01 for m in (self.pan, self.tilt))

    def request(self, req, now):
        self.advance(now)
        if req.get("op") == "status":
            return {
                "ok": True,
                "sharing": True,
                "session": self.session,
                "can_follow": True,
                "inspecting": False,
                "moving": self.moving(),
                "magnification": self.magnification,
            }
        if req.get("op") != "follow" or req.get("session") != self.session:
            return {"ok": False, "error": "invalid request or share"}

        action = req.get("action")
        if action == "begin":
            if self.lease:
                return {"ok": False, "error": "busy"}
            self.lease = secrets.token_hex(16)
        elif not self.lease or req.get("follow") != self.lease:
            return {"ok": False, "error": "follow ended: expired"}
        elif action in ("end", "tracking"):
            self.release(now)
            return {"ok": True}
        elif action == "aim":
            if "pan" in req or "tilt" in req:
                try:
                    values = [
                        float(req[k])
                        for k in ("pan", "tilt")
                        if type(req[k]) in (str, int, float)
                    ]
                    if len(values) != 2 or not all(map(isfinite, values)):
                        raise ValueError
                except (KeyError, ValueError, TypeError, OverflowError):
                    return {"ok": False, "error": "invalid angles"}
                before = self.pan.command, self.tilt.command
                self.pan.aim(now, values[0])
                self.tilt.aim(now, values[1])
                if before != (self.pan.command, self.tilt.command):
                    self.move_id += 1
        else:
            return {"ok": False, "error": "unknown action"}

        self.expires = now + self.lease_ms
        at, pan, tilt = self.samples[0]
        return {
            "ok": True,
            "follow": self.lease,
            "mode": "standard",
            "pan": pan,
            "tilt": tilt,
            "pan_age_ms": now - at,
            "tilt_age_ms": now - at,
            "magnification": self.magnification,
        }


def positive(value):
    value = float(value)
    if not isfinite(value) or value <= 0:
        raise ValueError("expected a positive finite number")
    return value


class Scene:
    def __init__(self, path, preload=False, stamp=False):
        data = json.loads(path.read_text())
        self.fps = positive(data["fps"])
        self.fx, self.fy = positive(data["fx"]), positive(data["fy"])
        self.source_pan = float(data.get("source_pan_deg", 0))
        if not isfinite(self.source_pan):
            raise ValueError("Invalid source camera pan")
        self.width, self.height = data["width"], data["height"]
        root = path.resolve().parent
        self.files = []
        self.stamp = stamp
        self.cache = {}
        for frame in data["frames"]:
            name = Path(frame["file"])
            source = (root / name).resolve(strict=True)
            if (
                name.is_absolute()
                or not source.is_relative_to(root)
                or not source.is_file()
                or source.suffix.lower() not in (".png", ".jpg", ".jpeg")
            ):
                raise ValueError("Expected a relative rendered image inside the scene")
            self.files.append(source)
        if not self.files:
            raise ValueError("Empty scene")
        if preload:
            for source in set(self.files):
                raw = source.read_bytes()
                if hashlib.sha256(raw).hexdigest() != data["images"][source.name]:
                    raise ValueError("Stale scene image")
                self.cache[source] = cv2.imdecode(
                    np.frombuffer(raw, np.uint8),
                    cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION,
                )
        self.cached = None
        self.read(0)

    def index(self, elapsed_ms):
        i = int(max(elapsed_ms, 0) * self.fps / 1000)
        return min(i, len(self.files) - 1), i >= len(self.files)

    def read(self, index):
        path = self.files[index]
        if path != self.cached:
            image = self.cache.get(path)
            if image is None:
                image = cv2.imread(
                    str(path), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION
                )
            if image is None or image.shape[:2] != (self.height, self.width):
                raise ValueError(f"Bad rendered frame at index {index}")
            self.image, self.cached = image, path
        return self.image

    def render(self, index, pan, tilt, zoom, retain, seq):
        matrix = projection(
            self.width, self.height, self.fx, self.fy, pan - self.source_pan, tilt, zoom
        )
        image = warp(self.read(index), matrix)
        if self.stamp:
            # Eight-pixel cells in the top margin, outside the 16:9 preview.
            # Read back from the actual displayed video instead of guessing its lag.
            header = seq.to_bytes(3, "big")
            bits = np.unpackbits(
                np.frombuffer(header + bytes([sum(header) % 256]), dtype=np.uint8)
            )
            image[:8, :256] = np.repeat(bits * 255, 8)[None, :, None]
        ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 95])
        if not ok or not 3 <= data.size <= 900_000:
            raise ValueError("Invalid JPEG size")
        jpeg = data.tobytes()
        if retain:
            with retain.open("xb") as file:
                file.write(jpeg)
        return jpeg, covered(matrix, self.width, self.height)


def line(obj):
    return json.dumps(obj, separators=(",", ":"), allow_nan=False) + "\n"


class Server:
    def __init__(self, scene, camera, fps, preroll_ms, images, truth, events):
        self.scene, self.camera = scene, camera
        self.fps, self.preroll_ms = fps, preroll_ms
        self.images, self.truth, self.events = images, truth, events
        self.origin = time.monotonic_ns()
        self.start = None
        self.seq = 0
        self.streaming = False
        self.stopped = asyncio.Event()

    async def stream(self, writer):
        loop = asyncio.get_running_loop()
        if self.start is None:
            self.start = time.monotonic_ns()
        while not self.stopped.is_set() and not writer.is_closing():
            capture = time.monotonic_ns()
            wall = time.time_ns()
            elapsed = (capture - self.start) / 1e6 - self.preroll_ms
            index, ended = self.scene.index(elapsed)
            cam = self.camera
            pan, tilt = cam.advance((capture - self.origin) / 1e6)
            self.seq += 1
            header = {
                "ok": True,
                "session": cam.session,
                "seq": self.seq,
                "move_id": cam.move_id,
                "moving": cam.moving(),
            }
            path = self.images / f"{self.seq:08d}.jpg" if self.images else None
            jpeg, valid = await loop.run_in_executor(
                None,
                self.scene.render,
                index,
                pan,
                tilt,
                cam.magnification,
                path,
                self.seq,
            )
            age = (time.monotonic_ns() - capture) / 1e6
            header.update(age_ms=age, bytes=len(jpeg))
            writer.write(line(header).encode() + jpeg)
            self.truth.write(
                line(
                    {
                        "seq": self.seq,
                        "frame_index": index,
                        "captured_at_ms": wall / 1e6,
                        "wall_ns": wall,
                        "capture_ns": capture,
                        "elapsed_ms": elapsed,
                        "pan": pan,
                        "tilt": tilt,
                        "magnification": cam.magnification,
                        "covered": valid,
                        "ended": ended,
                        "jpeg": str(path) if path else None,
                        "age_ms": age,
                        "move_id": header["move_id"],
                        "moving": header["moving"],
                    }
                )
            )

            await asyncio.wait_for(writer.drain(), timeout=2)
            now = time.monotonic_ns()
            tick = int((now - self.start) * self.fps / 1e9) + 1
            try:
                await asyncio.wait_for(
                    self.stopped.wait(),
                    timeout=max(0, tick / self.fps - (now - self.start) / 1e9),
                )
            except TimeoutError:
                pass

    async def client(self, reader, writer):
        try:
            try:
                raw = await asyncio.wait_for(reader.readline(), timeout=2)
                req = json.loads(raw)
                if not raw.endswith(b"\n") or not isinstance(req, dict):
                    raise ValueError
            except (ValueError, RecursionError, TimeoutError):
                req = {}

            if req.get("op") == "stream" and not self.streaming:
                self.streaming = True
                try:
                    await self.stream(writer)
                finally:
                    self.streaming = False
                return

            stamp = time.monotonic_ns()
            cam = self.camera
            reply = cam.request(req, (stamp - self.origin) / 1e6)
            action = req.get("action") if req.get("op") == "follow" else req.get("op")
            if action not in ("status", "begin", "aim", "end", "tracking"):
                action = "invalid"
            self.events.write(
                line(
                    dict(
                        at_ns=stamp,
                        at_ms=time.time_ns() / 1e6,
                        action=action,
                        ok=reply["ok"],
                        target_pan=cam.pan.command,
                        target_tilt=cam.tilt.command,
                        **{
                            k: reply[k]
                            for k in (
                                "pan",
                                "tilt",
                                "pan_age_ms",
                                "tilt_age_ms",
                                "error",
                            )
                            if k in reply
                        },
                    )
                )
            )
            writer.write(line(reply).encode())
            await writer.drain()
        except (ConnectionError, TimeoutError):
            pass
        finally:
            writer.close()


async def serve(args, executor):
    loop = asyncio.get_running_loop()
    loop.set_default_executor(executor)
    scene = Scene(args.scene, args.preload, args.stamp)
    camera = Camera(args.magnification, args.sample_ms, args.lag_ms, args.lease_ms)
    home = Path(tempfile.mkdtemp(prefix="s", dir=args.home_parent.resolve(strict=True)))
    address = home / SOCKET
    if len(os.fsencode(address)) >= 104:
        raise ValueError("macOS socket path too long, choose a shorter --home-parent")
    address.parent.mkdir(parents=True, mode=0o700)
    images = home / "frames" if args.retain else None
    if images:
        images.mkdir()
    with (
        closing(socket.socket(socket.AF_UNIX)) as sock,
        (home / "truth.jsonl").open("x", buffering=1) as truth,
        (home / "events.jsonl").open("x", buffering=1) as events,
    ):
        sock.bind(str(address))
        server = Server(scene, camera, args.fps, args.preroll_ms, images, truth, events)
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, server.stopped.set)
        async with (
            asyncio.TaskGroup() as clients,
            await asyncio.start_unix_server(
                lambda r, w: clients.create_task(server.client(r, w)),
                sock=sock,
                limit=65536,
            ),
        ):
            print(
                line(
                    {
                        "home": str(home),
                        "socket": str(address),
                        "truth": truth.name,
                        "events": events.name,
                    }
                ),
                end="",
                flush=True,
            )
            await server.stopped.wait()


def main():
    os.umask(0o077)
    cv2.setNumThreads(1)
    cv2.ocl.setUseOpenCL(False)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scene", type=Path)
    parser.add_argument("--home-parent", type=Path, required=True)
    parser.add_argument("--preload", action="store_true")
    parser.add_argument("--stamp", action="store_true")
    parser.add_argument("--retain", action="store_true")
    parser.add_argument("--preroll-ms", type=int, default=0)
    parser.add_argument("--fps", type=positive, default=30)
    parser.add_argument("--magnification", type=positive, default=1)
    parser.add_argument("--sample-ms", type=int, default=35)
    parser.add_argument("--lag-ms", type=int, default=20)
    parser.add_argument("--lease-ms", type=int, default=2000)
    args = parser.parse_args()
    if (
        args.sample_ms < 1
        or args.lag_ms < 0
        or args.lease_ms < 1
        or args.preroll_ms < 0
    ):
        parser.error("sample and lease must be positive, lag and preroll nonnegative")
    with ThreadPoolExecutor(max_workers=1) as executor:
        asyncio.run(serve(args, executor))


if __name__ == "__main__":
    main()
