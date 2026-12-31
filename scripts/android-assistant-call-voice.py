# /// script
# requires-python = ">=3.11"
# dependencies = ["aiortc==1.18.0", "aiohttp"]
# ///
"""A pretend voice service for the assistant call lab. It answers a phone's offer and plays a tone."""

import asyncio
import json
import math
import signal
import sys
from array import array

from aiohttp import web
from aiortc import MediaStreamTrack, RTCPeerConnection, RTCSessionDescription
from aiortc.contrib.media import MediaBlackhole
from aiortc.mediastreams import AudioStreamTrack

peers: dict[str, tuple[RTCPeerConnection, object]] = {}
packets: dict[str, int] = {}
levels: dict[str, int] = {}


class Listener(MediaStreamTrack):
    """Counts what the phone's microphone sends and how loud it is, so that a gap or silence shows."""

    kind = "audio"

    def __init__(self, track: MediaStreamTrack, call: str) -> None:
        super().__init__()
        self.track, self.call = track, call

    async def recv(self):
        frame = await self.track.recv()
        packets[self.call] = packets.get(self.call, 0) + 1
        samples = array("h", bytes(frame.planes[0]))
        levels[self.call] = round(math.sqrt(sum(x * x for x in samples) / len(samples)))
        return frame


async def offer(request: web.Request) -> web.Response:
    body = await request.json()
    call = body["call"]
    peer = RTCPeerConnection()
    channel = peer.createDataChannel("oai-events", negotiated=True, id=4)
    sink = MediaBlackhole()

    @peer.on("track")
    async def on_track(track: MediaStreamTrack) -> None:
        if track.kind == "audio":
            sink.addTrack(Listener(track, call))
            await sink.start()

    @channel.on("open")
    def on_open() -> None:
        channel.send(json.dumps({"type": "session.started"}))

    await peer.setRemoteDescription(RTCSessionDescription(body["sdp"], "offer"))
    peer.addTrack(AudioStreamTrack())
    await peer.setLocalDescription(await peer.createAnswer())
    peers[call] = (peer, channel)
    return web.json_response({"sdp": peer.localDescription.sdp})


async def state(_: web.Request) -> web.Response:
    return web.json_response(
        {
            call: {
                "connection": peer.connectionState,
                "ice": peer.iceConnectionState,
                "microphone_frames": packets.get(call, 0),
                "microphone_level": levels.get(call, 0),
            }
            for call, (peer, _) in peers.items()
        }
    )


async def close(request: web.Request) -> web.Response:
    """The provider ends the session."""
    peer, channel = peers[(await request.json())["call"]]
    channel.send(json.dumps({"type": "session.closed"}))
    await asyncio.sleep(0.2)
    await peer.close()
    return web.json_response({})


async def stop_with_lab(_: web.Application) -> None:
    """The lab holds our input open, so a lab that crashed does not leave us on its port."""
    asyncio.get_running_loop().add_reader(sys.stdin, lambda: signal.raise_signal(signal.SIGTERM))


app = web.Application()
app.on_startup.append(stop_with_lab)
app.add_routes(
    [web.post("/offer", offer), web.get("/state", state), web.post("/close", close)]
)
asyncio.set_event_loop(asyncio.new_event_loop())
web.run_app(app, host="127.0.0.1", port=int(sys.argv[1]), print=lambda _: print("listening", flush=True))
