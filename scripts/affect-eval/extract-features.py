#!/usr/bin/env python3
"""Offline camera-affect feature extractor.

Reads a spliced sequence MP4 and writes one JSONL record per 15 fps tick containing a
`VisualSample` (MediaPipe Face Landmarker: 52 ARKit blendshapes, head pose, gaze, eye openness,
heuristic hand/occlusion cues) and an `AcousticSample` (deterministic causal VAD, pause, RMS,
pitch flatness, sniffle/sobbing burst score).

All raw features and optional 640 px JPEG frames belong outside the repository under
`$OVERSEER_AFFECT_EVAL_DIR` (default `~/.local/share/overseer-affect-eval`).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
from collections import deque
from pathlib import Path
from urllib.request import urlopen

import cv2
import numpy as np

TICK_RATE = 15
AUDIO_RATE = 16000
MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
    "face_landmarker/float16/1/face_landmarker.task"
)
DEFAULT_DATA_DIR = Path(
    os.environ.get("OVERSEER_AFFECT_EVAL_DIR")
    or (Path.home() / ".local/share/overseer-affect-eval")
)
DEFAULT_MODEL_PATH = DEFAULT_DATA_DIR / "models/face_landmarker.task"

# Must match BLENDSHAPE_NAMES in packages/camera-affect/src/contract.ts (52 canonical channels).
BLENDSHAPE_NAMES = [
    "browDownLeft",
    "browDownRight",
    "browInnerUp",
    "browOuterUpLeft",
    "browOuterUpRight",
    "cheekPuff",
    "cheekSquintLeft",
    "cheekSquintRight",
    "eyeBlinkLeft",
    "eyeBlinkRight",
    "eyeLookDownLeft",
    "eyeLookDownRight",
    "eyeLookInLeft",
    "eyeLookInRight",
    "eyeLookOutLeft",
    "eyeLookOutRight",
    "eyeLookUpLeft",
    "eyeLookUpRight",
    "eyeSquintLeft",
    "eyeSquintRight",
    "eyeWideLeft",
    "eyeWideRight",
    "jawForward",
    "jawLeft",
    "jawOpen",
    "jawRight",
    "mouthClose",
    "mouthDimpleLeft",
    "mouthDimpleRight",
    "mouthFrownLeft",
    "mouthFrownRight",
    "mouthFunnel",
    "mouthLeft",
    "mouthLowerDownLeft",
    "mouthLowerDownRight",
    "mouthPressLeft",
    "mouthPressRight",
    "mouthPucker",
    "mouthRight",
    "mouthRollLower",
    "mouthRollUpper",
    "mouthShrugLower",
    "mouthShrugUpper",
    "mouthSmileLeft",
    "mouthSmileRight",
    "mouthStretchLeft",
    "mouthStretchRight",
    "mouthUpperUpLeft",
    "mouthUpperUpRight",
    "noseSneerLeft",
    "noseSneerRight",
    "tongueOut",
]
BLENDSHAPE_SET = set(BLENDSHAPE_NAMES)


def clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    if not math.isfinite(value):
        return low
    return max(low, min(high, float(value)))


def round4(value: float) -> float:
    return round(float(value), 4)


def ensure_model(model_path: Path) -> Path:
    if model_path.is_file() and model_path.stat().st_size > 0:
        return model_path
    model_path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = model_path.with_suffix(".download")
    print(f"Downloading Face Landmarker model to {model_path}...", file=sys.stderr)
    with urlopen(MODEL_URL) as response, open(temp_path, "wb") as handle:
        shutil.copyfileobj(response, handle)
    if temp_path.stat().st_size == 0:
        temp_path.unlink(missing_ok=True)
        raise RuntimeError("Downloaded Face Landmarker model is empty")
    os.replace(temp_path, model_path)
    return model_path


def tick_times(duration_ms: int) -> list[int]:
    times: list[int] = []
    index = 0
    while True:
        at_ms = int(round(index * 1000 / TICK_RATE))
        if at_ms >= duration_ms:
            break
        times.append(at_ms)
        index += 1
    return times


def determine_duration_ms(
    cap: cv2.VideoCapture, input_path: Path, override_ms: int | None
) -> int:
    if override_ms is not None and override_ms > 0:
        return int(override_ms)
    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        result = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nw=1:nk=1",
                str(input_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0:
            try:
                seconds = float(result.stdout.strip())
                if math.isfinite(seconds) and seconds > 0:
                    return int(round(seconds * 1000))
            except ValueError:
                pass
    fps = cap.get(cv2.CAP_PROP_FPS) or 0.0
    frame_count = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0.0
    if fps > 0 and frame_count > 0:
        return int(round(frame_count / fps * 1000))
    raise RuntimeError(
        f"Could not determine duration for {input_path}; pass --duration-ms"
    )


def load_audio_pcm(input_path: Path) -> np.ndarray:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return np.zeros(0, dtype=np.float32)
    result = subprocess.run(
        [
            ffmpeg,
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(input_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(AUDIO_RATE),
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "pipe:1",
        ],
        capture_output=True,
        check=False,
    )
    if result.returncode != 0 or not result.stdout:
        return np.zeros(0, dtype=np.float32)
    samples = np.frombuffer(result.stdout, dtype=np.int16).astype(np.float32) / 32768.0
    return samples


def estimate_pitch(window: np.ndarray) -> float | None:
    if window.size < int(AUDIO_RATE * 0.03):
        return None
    energy = float(np.mean(window * window))
    if energy < 1e-6:
        return None
    centered = window - float(np.mean(window))
    corr = np.correlate(centered, centered, mode="full")[centered.size - 1 :]
    if corr[0] <= 1e-9:
        return None
    corr = corr / corr[0]
    min_lag = max(1, int(AUDIO_RATE / 450))
    max_lag = min(centered.size - 2, int(AUDIO_RATE / 70))
    if max_lag <= min_lag:
        return None
    region = corr[min_lag : max_lag + 1]
    best_offset = int(np.argmax(region))
    peak = float(region[best_offset])
    if peak < 0.35:
        return None
    lag = min_lag + best_offset
    # Parabolic interpolation around the winning lag.
    if min_lag < lag < max_lag:
        before = float(corr[lag - 1])
        current = float(corr[lag])
        after = float(corr[lag + 1])
        denom = before - 2.0 * current + after
        if abs(denom) > 1e-9:
            lag = lag + 0.5 * (before - after) / denom
    if lag <= 0:
        return None
    hz = AUDIO_RATE / lag
    if hz < 60 or hz > 500:
        return None
    return hz


def analyze_audio(audio: np.ndarray, times_ms: list[int]) -> list[dict]:
    window_samples = int(AUDIO_RATE * 0.04)
    recent_pitches: deque[float] = deque(maxlen=60)
    recent_rms: deque[float] = deque(maxlen=45)
    noise_floor = 0.004
    speech_until_ms = -1
    last_speech_ms: int | None = None
    results: list[dict] = []

    for at_ms in times_ms:
        end = min(audio.size, int(round(at_ms * AUDIO_RATE / 1000)) + 1)
        start = max(0, end - window_samples)
        window = audio[start:end] if end > start else np.zeros(0, dtype=np.float32)

        if window.size > 0:
            rms_linear = float(
                math.sqrt(float(np.mean(window.astype(np.float64) ** 2)))
            )
        else:
            rms_linear = 0.0
        rms = clamp(rms_linear * 2.0)

        threshold = max(0.01, noise_floor * 2.5)
        raw_speech = rms_linear > threshold
        if raw_speech:
            speech_until_ms = max(speech_until_ms, at_ms + 150)
        speech_active = raw_speech or at_ms < speech_until_ms
        if not speech_active:
            noise_floor = 0.98 * noise_floor + 0.02 * min(rms_linear, 0.02)

        if speech_active:
            pause_duration_ms = 0
            last_speech_ms = at_ms
        elif last_speech_ms is None:
            pause_duration_ms = at_ms
        else:
            pause_duration_ms = at_ms - last_speech_ms

        pitch_hz = estimate_pitch(window) if rms_linear > 0.012 else None
        if pitch_hz is not None:
            recent_pitches.append(pitch_hz)
        if len(recent_pitches) >= 3:
            pitches = np.asarray(recent_pitches, dtype=np.float64)
            semitones = 12.0 * np.log2(np.maximum(pitches, 1.0) / 100.0)
            pitch_flatness = clamp(1.0 - float(np.std(semitones)) / 3.0)
        else:
            pitch_flatness = 0.0

        history = np.asarray(recent_rms, dtype=np.float64)
        local_median = float(np.median(history)) if history.size > 0 else 0.0
        transient = clamp((rms_linear - local_median * 1.8) / 0.08)
        high_ratio = 0.0
        if window.size >= 32:
            spectrum = np.abs(np.fft.rfft(window * np.hanning(window.size))) ** 2
            freqs = np.fft.rfftfreq(window.size, d=1.0 / AUDIO_RATE)
            total_energy = float(np.sum(spectrum))
            if total_energy > 1e-12:
                high_ratio = float(np.sum(spectrum[freqs >= 2500.0]) / total_energy)
        high_excess = clamp((high_ratio - 0.12) / 0.55)
        activity_weight = 1.0 if not speech_active else 0.35
        sniffle_sob_score = clamp(
            (0.65 * high_excess + 0.75 * transient) * activity_weight
        )
        recent_rms.append(rms_linear)

        sample: dict = {
            "atMs": at_ms,
            "speechActive": bool(speech_active),
            "pauseDurationMs": int(pause_duration_ms),
            "rms": round4(rms),
            "pitchFlatness": round4(pitch_flatness),
            "sniffleSobScore": round4(sniffle_sob_score),
        }
        if pitch_hz is not None:
            sample["pitchHz"] = round4(pitch_hz)
        results.append(sample)

    return results


def head_pose_from_matrix(matrix: object) -> dict:
    if matrix is None:
        return {"pitchDeg": 0.0, "yawDeg": 0.0, "rollDeg": 0.0}
    try:
        array = np.asarray(matrix, dtype=np.float64).reshape((4, 4))
    except (ValueError, TypeError):
        return {"pitchDeg": 0.0, "yawDeg": 0.0, "rollDeg": 0.0}
    rotation = array[:3, :3]
    sy = math.hypot(float(rotation[0, 0]), float(rotation[1, 0]))
    if sy > 1e-6:
        pitch_rad = math.atan2(float(rotation[2, 1]), float(rotation[2, 2]))
        yaw_rad = math.atan2(-float(rotation[2, 0]), sy)
        roll_rad = math.atan2(float(rotation[1, 0]), float(rotation[0, 0]))
    else:
        pitch_rad = math.atan2(-float(rotation[1, 2]), float(rotation[1, 1]))
        yaw_rad = math.atan2(-float(rotation[2, 0]), sy)
        roll_rad = 0.0
    # Map into the contract convention:
    # pitch > 0 chin down, yaw > 0 subject's right, roll > 0 clockwise toward subject's right.
    return {
        "pitchDeg": round4(clamp(math.degrees(pitch_rad), -90.0, 90.0)),
        "yawDeg": round4(clamp(-math.degrees(yaw_rad), -90.0, 90.0)),
        "rollDeg": round4(clamp(-math.degrees(roll_rad), -90.0, 90.0)),
    }


def gaze_from_landmarks(landmarks: list, blendshapes: dict) -> dict:
    x = 0.0
    y = 0.0
    used_iris = False
    if len(landmarks) >= 478:
        eyes = [
            (33, 133, 159, 145, 468),
            (362, 263, 386, 374, 473),
        ]
        xs: list[float] = []
        ys: list[float] = []
        for outer_i, inner_i, upper_i, lower_i, iris_i in eyes:
            outer = landmarks[outer_i]
            inner = landmarks[inner_i]
            upper = landmarks[upper_i]
            lower = landmarks[lower_i]
            iris = landmarks[iris_i]
            left_x = min(float(outer.x), float(inner.x))
            right_x = max(float(outer.x), float(inner.x))
            center_x = (left_x + right_x) / 2.0
            half_w = max((right_x - left_x) / 2.0, 1e-4)
            eye_top = min(float(upper.y), float(lower.y))
            eye_bottom = max(float(upper.y), float(lower.y))
            center_y = (eye_top + eye_bottom) / 2.0
            half_h = max((eye_bottom - eye_top) / 2.0, 1e-4)
            xs.append(clamp((float(iris.x) - center_x) / half_w, -1.0, 1.0))
            ys.append(clamp((float(iris.y) - center_y) / half_h, -1.0, 1.0))
        if xs and ys:
            x = float(np.mean(xs))
            y = float(np.mean(ys))
            used_iris = True
    if not used_iris:
        look_right = blendshapes.get("eyeLookOutLeft", 0.0) + blendshapes.get(
            "eyeLookInRight", 0.0
        )
        look_left = blendshapes.get("eyeLookInLeft", 0.0) + blendshapes.get(
            "eyeLookOutRight", 0.0
        )
        look_down = blendshapes.get("eyeLookDownLeft", 0.0) + blendshapes.get(
            "eyeLookDownRight", 0.0
        )
        look_up = blendshapes.get("eyeLookUpLeft", 0.0) + blendshapes.get(
            "eyeLookUpRight", 0.0
        )
        x = clamp(look_right - look_left, -1.0, 1.0)
        y = clamp(look_down - look_up, -1.0, 1.0)
    return {
        "x": round4(clamp(x, -1.0, 1.0)),
        "y": round4(clamp(y, -1.0, 1.0)),
        "onScreen": False,
    }


def skin_fraction(frame_bgr: np.ndarray, landmarks: list, indices: list[int]) -> float:
    height, width = frame_bgr.shape[:2]
    if not landmarks or width == 0 or height == 0:
        return 0.0
    xs = [
        clamp(float(landmarks[i].x), 0.0, 1.0) * width
        for i in indices
        if i < len(landmarks)
    ]
    ys = [
        clamp(float(landmarks[i].y), 0.0, 1.0) * height
        for i in indices
        if i < len(landmarks)
    ]
    if not xs or not ys:
        return 0.0
    pad_x = max(2.0, (max(xs) - min(xs)) * 0.12)
    pad_y = max(2.0, (max(ys) - min(ys)) * 0.12)
    left = int(max(0, min(xs) - pad_x))
    right = int(min(width, max(xs) + pad_x + 1))
    top = int(max(0, min(ys) - pad_y))
    bottom = int(min(height, max(ys) + pad_y + 1))
    if right <= left or bottom <= top:
        return 0.0
    crop = frame_bgr[top:bottom, left:right]
    ycrcb = cv2.cvtColor(crop, cv2.COLOR_BGR2YCrCb)
    skin = (
        (ycrcb[:, :, 0] > 40)
        & (ycrcb[:, :, 1] >= 133)
        & (ycrcb[:, :, 1] <= 173)
        & (ycrcb[:, :, 2] >= 77)
        & (ycrcb[:, :, 2] <= 127)
    )
    return float(np.mean(skin)) if skin.size > 0 else 0.0


def hand_face_heuristic(
    frame_bgr: np.ndarray,
    landmarks: list,
    blendshapes: dict,
    pose: dict,
    eye_openness: float,
) -> dict:
    blink_l = blendshapes["eyeBlinkLeft"]
    blink_r = blendshapes["eyeBlinkRight"]
    asymmetry = abs(blink_l - blink_r)
    blink_avg = (blink_l + blink_r) / 2.0
    jaw_open = blendshapes["jawOpen"]
    mouth_press = (
        blendshapes["mouthPressLeft"]
        + blendshapes["mouthPressRight"]
        + blendshapes["mouthFrownLeft"]
        + blendshapes["mouthFrownRight"]
    ) / 4.0
    head_down = pose["pitchDeg"] >= 18.0
    eye_indices = [33, 133, 159, 145, 362, 263, 386, 374, 468, 473]
    mouth_indices = [0, 17, 61, 291, 13, 14, 37, 267]
    eye_skin = skin_fraction(frame_bgr, landmarks, eye_indices)
    mouth_skin = skin_fraction(frame_bgr, landmarks, mouth_indices)

    covering_eyes = eye_openness <= 0.25 and (
        (asymmetry >= 0.2 and blink_avg >= 0.35)
        or (head_down and eye_skin >= 0.5)
        or pose["pitchDeg"] >= 14.0
    )
    covering_mouth = (
        mouth_press >= 0.25 and jaw_open <= 0.02 and eye_openness <= 0.6
    ) or (mouth_skin >= 0.9 and jaw_open < 0.02 and blink_avg > 0.2)
    near_face = (
        covering_eyes
        or covering_mouth
        or asymmetry >= 0.35
        or (head_down and eye_openness <= 0.45)
    )
    head_in_hands = near_face and pose["pitchDeg"] >= 18.0 and eye_openness <= 0.35
    confidence = 0.0
    if covering_eyes:
        confidence = max(confidence, 0.72)
    if covering_mouth:
        confidence = max(confidence, 0.62)
    if near_face:
        confidence = max(confidence, 0.55)
    if head_in_hands:
        confidence = max(confidence, 0.8)
    return {
        "handNearFace": bool(near_face),
        "handCoveringEyes": bool(covering_eyes),
        "handCoveringMouth": bool(covering_mouth),
        "headInHands": bool(head_in_hands),
        "confidence": round4(clamp(confidence)),
    }


def analyze_visual(
    frame_bgr: np.ndarray,
    at_ms: int,
    landmarker: object,
    mp: object,
) -> dict:
    rgb = np.ascontiguousarray(cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB))
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
    result = landmarker.detect(image)
    faces = list(getattr(result, "face_landmarks", None) or [])
    face_count = len(faces)
    if face_count == 0:
        return {
            "atMs": at_ms,
            "ownerGate": {"status": "disabled", "faceCount": 0},
            "facePresent": False,
            "confidence": 0.0,
        }

    landmarks = faces[0]
    raw_blendshapes = getattr(result, "face_blendshapes", None) or []
    scores: dict[str, float] = {name: 0.0 for name in BLENDSHAPE_NAMES}
    if len(raw_blendshapes) > 0:
        for category in raw_blendshapes[0]:
            name = getattr(category, "category_name", "")
            if name in BLENDSHAPE_SET:
                scores[name] = round4(clamp(float(getattr(category, "score", 0.0))))
    # `_neutral` is a summary pseudo-channel and is intentionally excluded from the 52 channels.

    matrixes = getattr(result, "facial_transformation_matrixes", None) or []
    pose = head_pose_from_matrix(matrixes[0] if len(matrixes) > 0 else None)
    eye_openness = clamp(1.0 - (scores["eyeBlinkLeft"] + scores["eyeBlinkRight"]) / 2.0)
    gaze = gaze_from_landmarks(landmarks, scores)
    gaze["onScreen"] = bool(
        abs(gaze["x"]) <= 0.9
        and abs(gaze["y"]) <= 0.9
        and abs(pose["yawDeg"]) <= 35.0
        and abs(pose["pitchDeg"]) <= 30.0
    )
    hand_face = hand_face_heuristic(frame_bgr, landmarks, scores, pose, eye_openness)

    return {
        "atMs": at_ms,
        "ownerGate": {"status": "disabled", "faceCount": face_count},
        "facePresent": True,
        "confidence": 0.95,
        "blendshapes": scores,
        "headPose": pose,
        "gaze": gaze,
        "handFace": hand_face,
        "eyeOpenness": round4(eye_openness),
    }


def save_frame(
    frame_bgr: np.ndarray, frames_dir: Path, at_ms: int, max_size: int = 640
) -> dict:
    height, width = frame_bgr.shape[:2]
    scale = min(1.0, max_size / max(height, width))
    if scale < 1.0:
        resized = cv2.resize(
            frame_bgr,
            (max(1, int(round(width * scale))), max(1, int(round(height * scale)))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        resized = frame_bgr
    out_height, out_width = resized.shape[:2]
    file_name = f"frame-{at_ms:06d}.jpg"
    path = frames_dir / file_name
    cv2.imwrite(str(path), resized, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return {
        "atMs": at_ms,
        "file": file_name,
        "width": int(out_width),
        "height": int(out_height),
    }


def create_landmarker(model_path: Path):
    import mediapipe as mp

    options = mp.tasks.vision.FaceLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(model_path)),
        running_mode=mp.tasks.vision.RunningMode.IMAGE,
        num_faces=2,
        min_face_detection_confidence=0.5,
        min_face_presence_confidence=0.5,
        min_tracking_confidence=0.5,
        output_face_blendshapes=True,
        output_facial_transformation_matrixes=True,
    )
    landmarker = mp.tasks.vision.FaceLandmarker.create_from_options(options)
    return mp, landmarker


def extract(
    input_path: Path,
    output_path: Path,
    frames_dir: Path | None,
    model_path: Path,
    duration_override_ms: int | None,
) -> None:
    model_path = ensure_model(model_path)
    cap = cv2.VideoCapture(str(input_path))
    if not cap.isOpened():
        raise RuntimeError(f"Could not open video: {input_path}")
    try:
        duration_ms = determine_duration_ms(cap, input_path, duration_override_ms)
        times = tick_times(duration_ms)
        audio = load_audio_pcm(input_path)
        audio_samples = analyze_audio(audio, times)

        output_path.parent.mkdir(parents=True, exist_ok=True)
        temp_output = output_path.with_suffix(output_path.suffix + ".tmp")
        if frames_dir is not None:
            frames_dir.mkdir(parents=True, exist_ok=True)
        frame_index: list[dict] = []

        mp, landmarker = create_landmarker(model_path)
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        if not math.isfinite(fps) or fps <= 0:
            fps = 30.0
        current_frame: np.ndarray | None = None
        current_frame_index = -1
        ended = False

        try:
            with open(temp_output, "w", encoding="utf-8") as handle:
                for at_ms, acoustic in zip(times, audio_samples):
                    target_index = int(math.floor(at_ms * fps / 1000.0 + 1e-6))
                    while current_frame_index < target_index and not ended:
                        ok, frame = cap.read()
                        if not ok:
                            ended = True
                            break
                        current_frame = frame
                        current_frame_index += 1
                    if current_frame is None:
                        blank = np.zeros((16, 16, 3), dtype=np.uint8)
                        visual = analyze_visual(blank, at_ms, landmarker, mp)
                    else:
                        visual = analyze_visual(current_frame, at_ms, landmarker, mp)
                        if frames_dir is not None:
                            frame_index.append(
                                save_frame(current_frame, frames_dir, at_ms)
                            )
                    handle.write(
                        json.dumps(
                            {"atMs": at_ms, "visual": visual, "acoustic": acoustic},
                            separators=(",", ":"),
                        )
                        + "\n"
                    )
        finally:
            try:
                landmarker.close()
            except Exception:
                pass
            if frames_dir is not None and frame_index:
                (frames_dir / "index.json").write_text(
                    json.dumps({"version": 1, "frames": frame_index}, indent=2) + "\n",
                    encoding="utf-8",
                )
            cap.release()
        os.replace(temp_output, output_path)
    except Exception:
        try:
            cap.release()
        except Exception:
            pass
        raise


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Extract camera affect features from a spliced MP4."
    )
    parser.add_argument("--input", required=True, help="Input MP4 path")
    parser.add_argument("--output", required=True, help="Output JSONL path")
    parser.add_argument(
        "--frames-dir", default=None, help="Optional directory for 640 px JPEG frames"
    )
    parser.add_argument(
        "--model", default=str(DEFAULT_MODEL_PATH), help="Face Landmarker task path"
    )
    parser.add_argument(
        "--duration-ms", type=int, default=None, help="Override video duration in ms"
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    extract(
        Path(args.input),
        Path(args.output),
        Path(args.frames_dir) if args.frames_dir else None,
        Path(args.model),
        args.duration_ms,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
