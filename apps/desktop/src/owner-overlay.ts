import type { OwnerFaceBox, OwnerTrackObservation } from "@overseer/camera-vision";

/** Same center crop as the video element's object-fit: cover. */
export function projectOwnerBox(
  box: OwnerFaceBox,
  width: number,
  height: number,
  viewWidth: number,
  viewHeight: number,
) {
  const scale = Math.max(viewWidth / width, viewHeight / height);
  const x = (viewWidth - width * scale) / 2;
  const y = (viewHeight - height * scale) / 2;
  return {
    left: x + box.xMin * width * scale,
    top: y + box.yMin * height * scale,
    width: (box.xMax - box.xMin) * width * scale,
    height: (box.yMax - box.yMin) * height * scale,
  };
}

export function bindOwnerOverlay(video: HTMLVideoElement) {
  const mark = document.createElement("div");
  mark.className = "owner-mark";
  mark.setAttribute("aria-hidden", "true");
  mark.hidden = true;
  const tab = document.createElement("span");
  tab.textContent = "ADMIN";
  mark.append(tab);
  video.after(mark);
  let current: OwnerTrackObservation | undefined;
  function paint() {
    const { videoWidth: w, videoHeight: h, clientWidth: vw, clientHeight: vh } = video;
    if (!current?.box || !w || !h || !vw || !vh) {
      mark.hidden = true;
      return;
    }
    const r = projectOwnerBox(current.box, w, h, vw, vh);
    mark.hidden = r.left + r.width <= 0 || r.top + r.height <= 0 || r.left >= vw || r.top >= vh;
    Object.assign(mark.style, {
      left: r.left + "px",
      top: r.top + "px",
      width: r.width + "px",
      height: r.height + "px",
    });
    tab.style.left = Math.max(-r.left, Math.min(0, vw - r.left - 36)) + "px";
    tab.style.top = (r.top >= 11 ? -11 : Math.max(0, -r.top)) + "px";
  }
  new ResizeObserver(paint).observe(video);
  video.addEventListener("resize", paint);
  return (observation: OwnerTrackObservation) => {
    const continuous =
      current?.box &&
      observation.box &&
      current.generation === observation.generation &&
      current.trackId === observation.trackId;
    current = observation;
    mark.classList.toggle("owner-mark--moving", !!continuous);
    paint();
    if (!continuous && !mark.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      mark.getAnimations().forEach((animation) => animation.cancel());
      mark.animate([{ transform: "scale(1.07)" }, { transform: "scale(1)" }], {
        duration: 120,
        easing: "ease-out",
      });
    }
  };
}
