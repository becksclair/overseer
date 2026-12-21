# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = ["grpcio-tools==1.85.3", "websockets==17.4"]
# ///
"""Send scripted speech to an Android emulator microphone and record its speaker."""

import argparse
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import wave
from array import array
from contextlib import closing, contextmanager, nullcontext
from datetime import datetime
from pathlib import Path
from urllib.request import urlopen
from uuid import uuid4

import grpc
from websockets.sync.client import connect

RATE = 24000
PACKET = RATE // 50  # 20 ms of PCM
PROBE_INPUT = 683
PROBE_REPLY = 1481
ROOT = Path(__file__).resolve().parents[1]
SDK = Path(
    os.environ.get("ANDROID_HOME")
    or os.environ.get("ANDROID_SDK_ROOT")
    or Path.home() / "Library/Android/sdk"
)
APP = "com.heliasar.overseer.dev"


def discovery(serial):
    directories = [
        Path.home() / "Library/Caches/TemporaryItems/avd/running",
        Path.home() / "Library/Android/avd/running",
        Path.home() / ".android/avd/running",
        Path(tempfile.gettempdir()) / "avd/running",
    ]
    if root := os.environ.get("ANDROID_EMULATOR_HOME"):
        directories.insert(0, Path(root) / "avd/running")
    for directory in directories:
        for ini in directory.glob("pid_*.ini"):
            properties = dict(
                line.split("=", 1)
                for line in ini.read_text().splitlines()
                if "=" in line
            )
            if serial != "emulator-" + properties.get("port.serial", ""):
                continue
            pid = re.fullmatch(r"pid_(\d+)(?:_info)?", ini.stem)
            if pid:
                try:
                    os.kill(int(pid[1]), 0)
                except ProcessLookupError:
                    continue
            if not properties.get("grpc.token"):
                raise RuntimeError(
                    "This AVD has no gRPC bearer token. Start the test AVD with -grpc-use-token."
                )
            return int(properties["grpc.port"]), properties["grpc.token"]
    raise RuntimeError(f"No running SDK emulator discovery file for {serial}")


def controller_api():
    directory = SDK / "emulator/lib"
    if not (directory / "emulator_controller.proto").is_file():
        raise RuntimeError(
            "Set ANDROID_HOME to the SDK containing emulator/lib/emulator_controller.proto"
        )
    sys.path.insert(0, str(directory))
    return grpc.protos_and_services("emulator_controller.proto")


def speech(line, voice=None, rate=None):
    with tempfile.TemporaryDirectory() as scratch:
        path = Path(scratch) / "caller.wav"
        subprocess.run(
            [
                "say",
                *(["-v", voice] if voice else []),
                *(["-r", str(rate)] if rate else []),
                "--file-format=WAVE",
                f"--data-format=LEI16@{RATE}",
                "-o",
                path,
                "--",
                line,
            ],
            check=True,
        )
        with wave.open(str(path), "rb") as source:
            if (
                source.getframerate(),
                source.getnchannels(),
                source.getsampwidth(),
            ) != (RATE, 1, 2):
                raise RuntimeError("Unexpected macOS speech format")
            return array("h", source.readframes(source.getnframes()))


def tone():
    return array(
        "h",
        (
            round(8000 * math.sin(2 * math.pi * PROBE_INPUT * i / RATE))
            for i in range(RATE * 2)
        ),
    )


def loud(samples):
    return bool(samples) and sum(s * s for s in samples) > len(samples) * 60**2


def carries_tone(samples, frequency):
    """Compare power at the oscillator frequency to total block power (Goertzel)."""
    if len(samples) < RATE // 100 or not loud(samples):
        return False
    coefficient = 2 * math.cos(2 * math.pi * frequency / RATE)
    first = second = 0.0
    for sample in samples:
        first, second = sample + coefficient * first - second, first
    power = first * first + second * second - coefficient * first * second
    return power > 0.2 * len(samples) * sum(s * s for s in samples)


def write_stereo(path, caller, speaker):
    frames = max(len(caller), len(speaker))
    stereo = array("h", [0]) * (2 * frames)
    stereo[: 2 * len(caller) : 2] = caller
    stereo[1 : 2 * len(speaker) + 1 : 2] = speaker
    with wave.open(str(path), "wb") as output:
        output.setparams((2, 2, RATE, 0, "NONE", "not compressed"))
        output.writeframes(stereo.tobytes())


def append_at(channel, offset, samples):
    if offset > len(channel):
        channel.frombytes(bytes((offset - len(channel)) * 2))
    channel.extend(samples)


def inject_wav_microphone(device, path, samples):
    """The SDK WAV driver keeps this inode open and reads interleaved stereo PCM."""
    with wave.open(str(path), "rb") as source:
        frames = source.getnframes()
        if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (
            2,
            2,
            44100,
        ):
            raise ValueError("Use a 44.1 kHz stereo PCM16 qemu_in.wav")
    gain = 8192 / max(1, max(map(abs, samples), default=0))
    pcm = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "s16le",
            "-ar",
            str(RATE),
            "-ac",
            "1",
            "-i",
            "pipe:0",
            "-af",
            f"volume={gain},pan=stereo|c0=c0|c1=c0",
            "-ar",
            "44100",
            "-f",
            "s16le",
            "pipe:1",
        ],
        input=samples.tobytes(),
        capture_output=True,
        check=True,
    ).stdout
    size = frames * 4
    if len(pcm) + 44100 * 4 > size:
        raise ValueError("The emulator input WAV is too short for this utterance")

    def replace(audio):
        with path.open("r+b") as dest, wave.open(dest, "wb") as out:
            out.setparams((2, 2, 44100, frames, "NONE", ""))
            out.writeframes(audio + bytes(size - len(audio)))
        result = subprocess.check_output(
            ["adb", "-s", device, "emu", "avd", "rewindaudio"], text=True
        )
        if result.strip().splitlines()[-1:] != ["OK"]:
            raise RuntimeError("The emulator failed to rewind its WAV microphone")

    try:
        replace(pcm)
        time.sleep(len(samples) / RATE + 0.5)
    finally:
        replace(b"")


class AudioRun:
    def __init__(self, stub, proto, metadata, probe):
        self.stub = stub
        self.proto = proto
        self.metadata = metadata
        self.format = proto.AudioFormat(
            samplingRate=RATE, format=proto.AudioFormat.AUD_FMT_S16
        )
        self.start = time.monotonic()
        self.caller = array("h")
        self.speaker = array("h")
        self.last_loud = self.start
        self.last_frame = None
        self.quiet_seconds = 0.0
        self.loud_seconds = 0.0
        self.probe_seconds = 0.0
        self.error = None
        self.stream = stub.streamAudio(self.format, metadata=metadata)
        self.thread = threading.Thread(target=self.capture, args=(probe,), daemon=True)
        self.thread.start()

    def capture(self, probe):
        try:
            for packet in self.stream:
                now = time.monotonic()
                samples = array("h", packet.audio)
                append_at(
                    self.speaker,
                    round((now - self.start) * RATE) - len(samples),
                    samples,
                )
                if not samples:
                    continue
                if self.last_frame is None or now - self.last_frame > max(
                    0.25, 2 * len(samples) / RATE
                ):
                    self.quiet_seconds = 0.0
                if loud(samples):
                    self.quiet_seconds = 0.0
                    self.last_loud = now
                    self.loud_seconds += len(samples) / RATE
                    if probe and carries_tone(samples, PROBE_REPLY):
                        self.probe_seconds += len(samples) / RATE
                else:
                    self.quiet_seconds += len(samples) / RATE
                self.last_frame = now
        except grpc.RpcError as error:
            if error.code() != grpc.StatusCode.CANCELLED:
                self.error = error

    def quiet(self, seconds):
        return (
            self.last_frame is not None
            and time.monotonic() - self.last_frame < 0.25
            and self.quiet_seconds >= seconds
            and time.monotonic() - self.last_loud >= seconds
        )

    def wait(self, condition, timeout, what):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.error:
                raise self.error
            if condition():
                return
            time.sleep(0.05)
        raise RuntimeError(f"Timed out waiting for {what}")

    def inject(self, samples):
        """Pace small frames so the emulator's real-time input buffer cannot run ahead."""
        audio = samples.tobytes() + bytes(
            PACKET * 2 * 25
        )  # 500 ms trailing silence for VAD
        started = time.monotonic()
        append_at(self.caller, round((started - self.start) * RATE), samples)
        fmt = self.proto.AudioFormat()
        fmt.CopyFrom(self.format)
        fmt.mode = self.proto.AudioFormat.MODE_REAL_TIME

        def packets():
            for pos in range(0, len(audio), PACKET * 2):
                time.sleep(max(0, started + pos / (2 * RATE) - time.monotonic()))
                yield self.proto.AudioPacket(
                    format=fmt, audio=audio[pos : pos + PACKET * 2]
                )

        self.stub.injectAudio(
            packets(), metadata=self.metadata, timeout=10 + len(audio) / (2 * RATE)
        )

    def close(self):
        self.stream.cancel()
        self.thread.join(5)


# Exercise the same foreground WebView microphone API used by Android voice. The input
# tone arms a different speaker tone, so even perfect microphone echo cannot pass.
PROBE = f"""(async () => {{
    if (document.querySelector('#voice-toggle')?.textContent.trim() !== 'Start voice')
      throw Error('Open the idle Overseer Dev app before probing');
    const context = new AudioContext();
    const mic = await navigator.mediaDevices.getUserMedia({{ audio: {{ echoCancellation: false, noiseSuppression: false, autoGainControl: false }} }});
    const close = () => {{ mic.getTracks().forEach(t => t.stop()); void context.close() }};
    try {{
      await context.resume();
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048; analyser.smoothingTimeConstant = 0;
      const source = context.createMediaStreamSource(mic);
      source.connect(analyser);
      const silent = context.createGain(); silent.gain.value=0; analyser.connect(silent).connect(context.destination);
      // Start audible playback before capture, as the greeting does on a live call.
      function beep(hz, seconds) {{
        const osc = context.createOscillator();
        const gain = context.createGain();
        gain.gain.value = 0.25; osc.frequency.value = hz;
        osc.connect(gain).connect(context.destination);
        osc.start(); osc.stop(context.currentTime + seconds);
      }}
      beep(900, 0.4);
      const levels = new Float32Array(analyser.frequencyBinCount);
      const index = Math.round({PROBE_INPUT} * analyser.fftSize / context.sampleRate);
      const stats = {{ peakDb: -160, highestFrequency: 0, frames: 0, detected: false }};
      window.__overseerAudioProbeStats = stats;
      let count = 0;
      const timer = setInterval(() => {{
        analyser.getFloatFrequencyData(levels);
        const peak = Math.max(levels[index-1], levels[index], levels[index+1]);
        ++stats.frames;
        if (peak > stats.peakDb) {{ stats.peakDb = peak; stats.highestFrequency = Math.round(levels.indexOf(Math.max(...levels)) * context.sampleRate / analyser.fftSize); }}
        count = peak > -45 && peak > Math.max(levels[index-5], levels[index+5]) + 9 ? count + 1 : 0;
        if (count < 3) return;
        stats.detected = true; clearInterval(timer);
        beep({PROBE_REPLY}, 0.8);
      }}, 30);
      const stop = () => {{ clearInterval(timer); clearTimeout(deadline); close(); delete window.__overseerStopAudioProbe; delete window.__overseerAudioProbeStats }};
      const deadline = setTimeout(stop, 20000);
      window.__overseerStopAudioProbe = stop;
      return true;
    }} catch (error) {{ close(); throw error }}
}})()"""


@contextmanager
def webview_probe(serial):
    adb = str(SDK / "platform-tools/adb")

    def command(*args):
        return subprocess.check_output([adb, "-s", serial, *args], text=True).strip()

    pid = command("shell", "pidof", "-s", APP)
    if not pid.isdecimal():
        raise RuntimeError("Open Overseer Dev before running the audio probe")
    port = command("forward", "tcp:0", f"localabstract:webview_devtools_remote_{pid}")
    try:
        with urlopen(f"http://127.0.0.1:{port}/json", timeout=5) as response:
            targets = json.load(response)
        page = next(
            (
                t
                for t in targets
                if t.get("type") == "page"
                and t.get("url", "").startswith("https://localhost/")
            ),
            None,
        )
        if not page:
            raise RuntimeError("Open the debug Overseer WebView before probing")
        with connect(
            page["webSocketDebuggerUrl"], open_timeout=5, proxy=None
        ) as socket:

            def evaluate(expression):
                socket.send(
                    json.dumps(
                        {
                            "id": 1,
                            "method": "Runtime.evaluate",
                            "params": {
                                "expression": expression,
                                "awaitPromise": True,
                                "returnByValue": True,
                                "userGesture": True,
                            },
                        }
                    )
                )
                while True:
                    response = json.loads(socket.recv(timeout=20))
                    if response.get("id") == 1:
                        if "error" in response or response["result"].get(
                            "exceptionDetails"
                        ):
                            raise RuntimeError(
                                "WebView audio probe failed. Open the idle app and grant microphone permission."
                            )
                        return response["result"]["result"].get("value")

            evaluate(PROBE)
            try:
                yield lambda: evaluate("window.__overseerAudioProbeStats")
            finally:
                evaluate("window.__overseerStopAudioProbe?.()")
    finally:
        command("forward", "--remove", f"tcp:{port}")


def run(args):
    lines = [(line, speech(line, args.voice, args.rate)) for line in args.say]
    proto, services = controller_api()
    port, token = discovery(args.device)
    folder = (
        args.output
        or ROOT
        / ".overseer/android-voice"
        / (datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid4().hex[:8])
    ).resolve()
    folder.mkdir(parents=True, mode=0o700, exist_ok=False)
    print(f"Evidence: {folder}", flush=True)
    turns = []
    report = {
        "device": args.device,
        "mode": "probe" if args.probe else "call",
        "turns": turns,
        "passed": False,
    }
    # A disposable self-test ledger contains one voice session. Its final transcript can
    # arrive before the last audio plays, so pair it with the independent speaker capture.
    ledger = (
        closing(sqlite3.connect(args.ledger.resolve().as_uri() + "?mode=ro", uri=True))
        if args.ledger
        else nullcontext(None)
    )
    with ledger as db, grpc.insecure_channel(f"127.0.0.1:{port}") as channel:

        def last_assistant_sequence():
            if db is None:
                return None
            return db.execute(
                "SELECT COALESCE(MAX(sequence), 0) FROM session_events "
                "WHERE event_type = 'AssistantTurnFinal' AND json_extract(envelope_json, '$.source') = 'openai'"
            ).fetchone()[0]

        grpc.channel_ready_future(channel).result(timeout=5)
        stub = services.EmulatorControllerStub(channel)
        audio = AudioRun(
            stub, proto, (("authorization", f"Bearer {token}"),), args.probe
        )
        try:
            (folder / "audio-ready").touch()
            print("Audio capture ready", flush=True)
            if args.probe:
                with webview_probe(args.device) as stats:
                    # Let Android finish routing the newly opened AudioRecord.
                    time.sleep(1.5)
                    audio.inject(tone())
                    report["webviewProbe"] = stats()
                    if not report["webviewProbe"]["detected"]:
                        raise RuntimeError(
                            f"Input pilot tone absent at WebView microphone: {report['webviewProbe']}"
                        )
                    audio.wait(
                        lambda: audio.probe_seconds >= 0.15,
                        10,
                        "the WebView's reply tone at the emulator speaker",
                    )
                    report["replyToneSeconds"] = round(audio.probe_seconds, 3)
            else:
                print(
                    "Waiting for a quiet emulator speaker"
                    if args.active_call
                    else "Waiting for Overseer's opening words and a quiet speaker",
                    flush=True,
                )
                audio.wait(
                    lambda: (
                        audio.quiet(args.quiet)
                        and (
                            args.active_call
                            or (
                                audio.loud_seconds >= 0.15
                                and (db is None or last_assistant_sequence() > 0)
                            )
                        )
                    ),
                    args.timeout,
                    "the greeting to finish"
                    if not args.active_call
                    else "a quiet speaker",
                )
                report["firstTurnReadySeconds"] = round(
                    time.monotonic() - audio.start, 2
                )
                for line, samples in lines:
                    before_turn = last_assistant_sequence()
                    print(f"Speaking: {line}", flush=True)
                    start = time.monotonic()
                    baseline = audio.loud_seconds
                    if args.wav_microphone:
                        append_at(
                            audio.caller, round((start - audio.start) * RATE), samples
                        )
                        inject_wav_microphone(args.device, args.wav_microphone, samples)
                    else:
                        audio.inject(samples)
                    if args.wait_for_result:
                        (folder / "speech-injected").touch()
                    audio.wait(
                        lambda baseline=baseline, before_turn=before_turn: (
                            audio.loud_seconds - baseline >= 0.15
                            and (
                                before_turn is None
                                or last_assistant_sequence() > before_turn
                            )
                            and audio.quiet(args.quiet)
                        ),
                        args.timeout,
                        "an audible reply and a quiet speaker",
                    )
                    turns.append(
                        {
                            "said": line,
                            "startSeconds": round(start - audio.start, 2),
                            "speakerSecondsSincePromptStart": round(
                                audio.loud_seconds - baseline, 2
                            ),
                        }
                    )
                if args.wait_for_result:
                    audio.wait(
                        lambda: (
                            (folder / "result-ready").exists()
                            and audio.quiet(args.quiet)
                        ),
                        args.timeout,
                        "the spoken operator result",
                    )
                if args.linger_s:
                    deadline = time.monotonic() + args.linger_s
                    audio.wait(
                        lambda: time.monotonic() >= deadline,
                        args.linger_s + 1,
                        "final response capture",
                    )
            report["passed"] = True
        finally:
            audio.close()
            write_stereo(folder / "recording.wav", audio.caller, audio.speaker)
            (folder / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    if args.say:
        # The guest speaker can be much quieter than the injected caller.
        # Keep the raw stereo evidence and make a level-matched mono listening copy.
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                folder / "recording.wav",
                "-filter_complex",
                (
                    "channelsplit=channel_layout=stereo[L][R];"
                    "[L]loudnorm=I=-18:TP=-2:LRA=11[caller];[R]loudnorm=I=-18:TP=-2:LRA=11[guest];"
                    "[caller][guest]amix=inputs=2:normalize=0,alimiter=limit=0.94:level=false,pan=mono|c0=c0"
                ),
                "-ar",
                "48000",
                "-c:a",
                "aac",
                "-b:a",
                "96k",
                folder / "recording.m4a",
            ],
            check=True,
        )
    print(
        "Audio probe passed" if args.probe else "Captured audible replies to every line"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rate", type=int, help="Local speech rate in words per minute")
    parser.add_argument("--voice", help="Local macOS say voice, e.g. Mónica")
    parser.add_argument(
        "--device", required=True, help="Selected emulator serial, e.g. emulator-5554"
    )
    parser.add_argument(
        "--wav-microphone",
        type=Path,
        help="SDK WAV backend qemu_in.wav for spoken Wear OS turns",
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--probe",
        action="store_true",
        help="Prove the virtual microphone and speaker with tones on an idle debug app",
    )
    mode.add_argument(
        "--say",
        action="append",
        default=[],
        help="Speak into a live call; repeat for additional turns",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="New evidence directory (default .overseer/android-voice/<run>)",
    )
    parser.add_argument(
        "--quiet",
        type=float,
        default=1.5,
        help="Silence before the next line, in seconds",
    )
    parser.add_argument(
        "--active-call",
        action="store_true",
        help="Inject into an already active call without waiting for a new greeting",
    )
    parser.add_argument(
        "--ledger",
        type=Path,
        help="Disposable single-call ledger for matching completed assistant turns",
    )
    parser.add_argument(
        "--wait-for-result",
        action="store_true",
        help="Keep recording until the controlling self-test observes the spoken T3 result",
    )
    parser.add_argument(
        "--linger-s",
        type=float,
        default=0,
        help="Extra seconds of speaker capture after the final response",
    )
    parser.add_argument(
        "--timeout", type=float, default=90, help="Maximum seconds to wait per reply"
    )
    args = parser.parse_args()
    if not re.fullmatch(r"emulator-\d+", args.device) or not all(
        line.strip() for line in args.say
    ):
        parser.error("Select a local emulator serial and use non-empty spoken lines")
    if args.active_call and not args.say:
        parser.error("--active-call requires --say")
    if not 0 < args.quiet < args.timeout < 3600:
        parser.error("Require 0 < quiet < timeout < 3600 seconds")
    if not 0 <= args.linger_s <= 3600:
        parser.error("Require 0 <= linger-s <= 3600 seconds")
    run(args)


if __name__ == "__main__":
    try:
        main()
    except (
        RuntimeError,
        OSError,
        grpc.RpcError,
        subprocess.CalledProcessError,
    ) as error:
        sys.exit(f"Audio run failed: {error}")
