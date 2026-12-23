# Rendered camera follow QA

Exercise the desktop app in a disposable macOS Sky Box. Blender supplies a moving, fictional adult and per-frame 3D reference points. The app enrolls her from a separate render, receives JPEGs over its normal Cam Kontrol socket, runs its vision workers and draws and steers as usual. The test substitutes a local peer, silence and a positive camera-control permission response. It exercises neither permission prompts nor real media devices. It never needs a saved profile or a running Cam Kontrol instance.

Each motion take here has one person. Crossing the room tests tracking a walk. Testing identity switches during a crossing between people requires a separate crowd scene.

## Prepare a private fixture

Run from the checkout root on Apple silicon with the usual desktop QA prerequisites, Blender on PATH, uv, Node with TypeScript support, and the same SFace model as desktop QA. Blender 5.3.1 and Python 3.12 were used for the fixture. Allow several GB outside the checkout. Use a fresh directory. Leave generated assets, models, the interpreter and evidence out of git.

```sh
umask 077
export SIM_HOME="$HOME/.local/share/overseer-sim-fixture"
mkdir -p "$SIM_HOME"
sim=scripts/camera-sim
uv python install 3.12 --no-bin
base=$(cd "$(dirname "$(uv python find --managed-python 3.12)")/.." && pwd -P)
cp -cR "$base" "$SIM_HOME/python"
py="$SIM_HOME/python/bin/python3.12"
uv pip install --python "$py" --target "$SIM_HOME/python/lib/python3.12/site-packages" numpy==2.5.5 opencv-python-headless==5.1.0.95
"$py" -B "$sim/blender/prepare.py"
"$py" -B -m unittest discover -s "$sim"
"$sim/blender/run.sh" audit checks --check
"$sim/blender/run.sh" reference revised 9
"$sim/blender/run.sh" ordinary --check stand sit seated across
"$sim/blender/run.sh" ordinary stand
take="$SIM_HOME/scene/ordinary/stand"
"$py" -B "$sim/blender/check.py" "$take/scene.json"
```

The ordinary takes use Cycles Metal at 30 Hz. The three chair cuts overlap one continuous capture and count as related trials. Their starts include a side view and a low seated face in the preview. The wider walk includes a reversal. Each has a one-second hold at either end. To probe a deep lean and fast recovery, use `"$sim/blender/run.sh" desk stress --device metal --denoise` and set `take="$SIM_HOME/scene/stress"`. For other scenarios see `run.sh --help`. The hallway tests export portal crossings. Sparse renders made with `--indices` are for checking single pictures and produce `samples.json` only. A playback take requires a complete `scene.json`.

## Run the real desktop loop

Keep a single worktree lease for a batch. Use a trusted standalone Python tree matching the guest architecture. Only stage synthetic inputs. The guest preloads decoded frames into memory. Budget about 2.5 GB for 249 unique 1664 × 1984 frames plus the app and guest. Each take is immutable, including the independent enrollment view. The build reuses the QA model files without copying any user profile.

```sh
box="$HOME/.agents/skills/sky-box/scripts/sky-box"
"$box" test -- --camera
key=$("$py" -B "$sim/stage.py" "$take" "$SIM_HOME/character/probe/09_ruby_clear.jpg" "$SIM_HOME/python")
"$box" test -- --camera-sim "$key" --sim-video
```

Read the returned evidence directory and lease ID. Omit `--sim-video` for timing measurements. Use `--zoom=1.5` for digital zoom or `--no-stamp` to check the effect of the diagnostic stamp. The latter disables mark alignment scoring. Keep the same base, take, clock and harness when comparing different controller revisions.

```sh
"$py" -B "$sim/score.py" "$evidence/test-results"
"$box" release --lease "$lease_id"
```

## Read a result

- A new guest home owns a new socket and profile. The simulator accepts one stream and one expiring follow lease. Pan and tilt have delays of 110 and 80 ms, time constants of 226 and 222 ms and a speed ceiling of 60 degrees per second. Readback is sampled every 35 ms with 20 ms lag by default. The stream covers 51.2 by 40.2 degrees at 1×.
- The lens stays at the Blender world origin, looking along +Y with +Z up. Each reprojected view matches a pinhole camera rotating about that point. The direct camera comparisons report color differences from resampling, lighting noise and denoising. Each nonzero pan or tilt must give a closer match than reversing that angle. Exposure age starts before reprojection and JPEG encoding. The model omits sensor and USB capture delay, translation, rolling shutter and parallax from a lens offset.
- A long pan can expose pixels beyond the wide render. The scorer prints the full report and exits unsuccessfully if that happens. Render a wider view or aim the source camera toward the middle of the sweep and record its pan in `source_pan_deg` (degrees left, default zero). Keep direct reference cameras, motor angles and 3D truth in the original axes.
- Check completion, projection coverage, stamp mismatches, display age and actual source frames seen before interpreting results. Compare head error to neutral fixed framing on exactly the same exposures. The 3D head centre and front-of-face marker are different references. A reference can fall outside the 640×480 camera image or inside the image but outside the middle 360 rows drawn in the preview.
- A small binary sequence and checksum above the preview links animation samples to the actual camera exposure. Multiple screen draws can share a camera frame. A square enclosing two centres is ambiguous. A missed centre can mean partial overlap, clipping, tracking lag or a wrong mark. Centre tests alone cannot establish visibility through occlusion. Recheck difficult cases against rendered geometry.
- This measures software behavior under a motor model. It cannot establish the feel on physical hardware.

## Sources

The [MPFB data license](https://github.com/makehumancommunity/mpfb2/blob/30c159e4632ce72a6c0c6ec9650987cf432608cc/LICENSE.md) covers the CC0 base, morph targets, skeleton and skin weights. The MakeHuman system pack is pinned by digest and each selected component is checked against its CC0 catalogue. No MPFB application code or input assets are vendored.

The data used in this project was obtained from mocap.cs.cmu.edu. The database was created with funding from NSF EIA-0196217. The [CMU terms](https://mocap.cs.cmu.edu/faqs.php) permit research and commercial projects and prohibit direct resale of motion data. Bruce Hahne’s MotionBuilder conversion adds no restrictions. See `blender/sources.json` for the individual clips, notices, URLs and digests.

The desktop workers use the existing [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (MIT), [ViTTrack](https://github.com/opencv/opencv_zoo/tree/main/models/object_tracking_vittrack) (Apache-2.0) and [SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface) (Apache-2.0) weights. This fixture ships no weights.
