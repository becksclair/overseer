#!/usr/bin/env python3
"""Keep one Android Emulator gRPC microphone open and accept WAV fixtures."""

from __future__ import annotations

import io
import os
import queue
import socket
import sys
import threading
import time
import wave
from collections.abc import Iterator

try:
    import grpc
except ImportError as error:
    raise SystemExit("python grpcio is required for emulator microphone injection") from error


METHOD = "/android.emulation.control.EmulatorController/injectAudio"
CHUNK_MILLISECONDS = 300
SAMPLE_RATE = 44_100
Request = tuple[bytes | None, socket.socket]


def varint(value: int) -> bytes:
    encoded = bytearray()
    while value >= 0x80:
        encoded.append((value & 0x7F) | 0x80)
        value >>= 7
    encoded.append(value)
    return bytes(encoded)


def bytes_field(number: int, value: bytes) -> bytes:
    return varint((number << 3) | 2) + varint(len(value)) + value


def audio_packet(audio: bytes, sample_rate: int) -> bytes:
    # AudioFormat: PCM16, mono, blocking delivery. Proto3 omits both zero values.
    audio_format = (
        varint(1 << 3) + varint(sample_rate) + varint(3 << 3) + varint(1)
    )
    return bytes_field(1, audio_format) + bytes_field(3, audio)


def packets(wav_bytes: bytes) -> Iterator[bytes]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as source:
        if source.getsampwidth() != 2 or source.getnchannels() != 1:
            raise ValueError("Emulator microphone fixture must be PCM16 mono")
        sample_rate = source.getframerate()
        if sample_rate < 8_000 or sample_rate > 48_000:
            raise ValueError("Emulator microphone fixture sample rate is unsupported")
        frames_per_chunk = max(1, sample_rate * CHUNK_MILLISECONDS // 1_000)
        while True:
            audio = source.readframes(frames_per_chunk)
            if not audio:
                return
            yield audio_packet(audio, sample_rate)


def read_exact(connection: socket.socket, length: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < length:
        chunk = connection.recv(length - len(chunks))
        if not chunk:
            raise EOFError("Emulator microphone client disconnected")
        chunks.extend(chunk)
    return bytes(chunks)


def serve_requests(path: str, requests: queue.Queue[Request]) -> None:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(path)
        os.chmod(path, 0o600)
        server.listen()
        while True:
            connection, _ = server.accept()
            try:
                length = int.from_bytes(read_exact(connection, 8), "big")
                payload = read_exact(connection, length) if length else None
                requests.put((payload, connection))
                if payload is None:
                    return
            except Exception:
                connection.close()
                raise


def microphone_stream(requests: queue.Queue[Request]) -> Iterator[bytes]:
    # Register the replacement input before WebView opens getUserMedia().
    initial_silence = bytes(SAMPLE_RATE * 2 * CHUNK_MILLISECONDS // 1_000)
    for _ in range(10):
        yield audio_packet(initial_silence, SAMPLE_RATE)
    # gRPC can pull ahead of server processing. Keep the bootstrap recorder
    # alive long enough for the emulator to consume the queued three seconds.
    time.sleep(3)
    print("READY", flush=True)
    while True:
        wav_bytes, connection = requests.get()
        if wav_bytes is None:
            connection.sendall(b"OK")
            connection.close()
            return
        try:
            yield from packets(wav_bytes)
            connection.sendall(b"OK")
        except Exception:
            connection.sendall(b"ERROR")
            raise
        finally:
            connection.close()


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: emulator-grpc-audio.py HOST:PORT SOCKET")
    token = os.environ.get("OVERSEER_EMULATOR_GRPC_TOKEN")
    if not token:
        raise SystemExit("Android Emulator gRPC token is unavailable")
    socket_path = sys.argv[2]
    requests: queue.Queue[Request] = queue.Queue()
    server = threading.Thread(target=serve_requests, args=(socket_path, requests), daemon=True)
    server.start()
    try:
        with grpc.insecure_channel(sys.argv[1]) as channel:
            grpc.channel_ready_future(channel).result(timeout=10)
            inject = channel.stream_unary(
                METHOD,
                request_serializer=lambda value: value,
                response_deserializer=lambda value: value,
            )
            inject(
                microphone_stream(requests),
                metadata=(("authorization", f"Bearer {token}"),),
                timeout=300,
            )
    finally:
        if os.path.exists(socket_path):
            os.unlink(socket_path)


if __name__ == "__main__":
    main()
