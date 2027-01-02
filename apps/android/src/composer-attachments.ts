import { isPhoto, readBase64 } from "./chat-photo.ts";

// Keep the picker grant with the message in the outbox. Only photos need WebView bytes
// for the existing resize and thumbnail path.
export type AndroidPick = { name: string; uri: string; mime?: string };
export const ANDROID_URI = "application/x-overseer-android-uri";

export async function pickedAttachment(
  { name, uri, mime }: AndroidPick,
  read: (uri: string) => Promise<Blob>,
) {
  const pointer = new File([uri], name, { type: ANDROID_URI });
  if (!isPhoto(pointer) && !mime?.startsWith("image/")) return pointer;
  const bytes = await read(uri);
  return new File([bytes], name, { type: mime ?? bytes.type });
}

export async function uploadSource(file: File) {
  return file.type === ANDROID_URI
    ? { uri: await file.text() }
    : { base64: await readBase64(file, file.name) };
}

/** Why a file was not attached. The native side passes on only the daemon's status. */
export function uploadProblem(filename: string, error: unknown) {
  const code = (error as { code?: unknown })?.code;
  if (code === "HTTP_507") return `${filename} was not sent. The computer needs more disk space.`;
  if (code === "FILE_UNAVAILABLE")
    return `${filename} is unavailable. Pick the file again to send it.`;
  if (code === "HTTP_400" || code === "HTTP_413")
    return `${filename} was refused. For large files, check the computer is up to date.`;
  if (code === "UPLOAD_TIMEOUT")
    return `${filename} was not sent. The upload timed out. Try again.`;
  if (code === "HTTP_415" && /\.hei[cf]$/i.test(filename))
    return `${filename} was not sent. Overseer could not read this photo. Try a JPEG copy.`;
  return code === "HTTP_415"
    ? `${filename} was not sent. Overseer does not support this type of file. Remove it to send the rest.`
    : `${filename} was not sent. Check the connection and try again.`;
}

export function mountComposerAttachments(
  form: HTMLFormElement,
  app: HTMLElement,
  addFiles: (files: File[]) => void,
  pick?: (media: boolean) => Promise<File[]>,
) {
  const get = <T extends HTMLElement>(id: string) => form.querySelector<T>(id)!;
  const menu = get("#attachment-menu");
  const sheet = get("#camera-sheet");
  const video = get<HTMLVideoElement>("#camera-preview");
  const status = get("#camera-status");
  const capture = get<HTMLButtonElement>("#capture-photo");
  let stream: MediaStream | undefined;
  let cameraGeneration = 0;
  let pendingPicker: HTMLInputElement | undefined;

  // Both popovers open above what is being written, not above a card that waits for an answer.
  const cards = form.querySelectorAll(
    ":scope > :is(#action-approval-root, #draft-card-root, #owner-cards-root)",
  );
  new ResizeObserver(() => {
    // Resizing the drawer also resizes observed ancestors of the composer.
    // Apply after delivery, especially when leaving the tablet layout.
    requestAnimationFrame(() => {
      const { top, bottom } = form.getBoundingClientRect();
      const start = Math.max(top, ...Array.from(cards, (c) => c.getBoundingClientRect().bottom));
      app.style.setProperty("--drawer-composer-height", `${bottom - start}px`);
    });
  }).observe(form, { box: "border-box" });

  function close() {
    menu.hidePopover();
    sheet.hidePopover();
  }

  // Keep the keyboard and draft in place while choosing an attachment source.
  get("#pick-attachments").addEventListener("mousedown", (event) => {
    if (document.activeElement === form.querySelector("textarea")) event.preventDefault();
  });

  for (const [buttonId, inputId] of [
    ["#open-photos", "#chat-photos"],
    ["#open-files", "#chat-files"],
  ] as const) {
    const input = get<HTMLInputElement>(inputId);
    get(buttonId).addEventListener("click", () => {
      menu.hidePopover();
      pendingPicker = input;
      if (!pick) return input.click();
      void pick(inputId === "#chat-photos").then((files) => {
        if (pendingPicker === input) addFiles(files);
        pendingPicker = undefined;
      });
    });
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      input.value = "";
      if (pendingPicker === input) addFiles(files);
      pendingPicker = undefined;
    });
    input.addEventListener("cancel", () => {
      pendingPicker = undefined;
    });
  }

  function releaseCamera() {
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = undefined;
    video.srcObject = null;
    video.hidden = true;
    capture.disabled = true;
  }

  sheet.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState === "closed") {
      cameraGeneration++;
      releaseCamera();
    }
  });

  function cameraError(message: string) {
    releaseCamera();
    status.textContent = message;
    status.hidden = false;
  }

  get("#open-camera").addEventListener("click", async () => {
    menu.hidePopover();
    sheet.showPopover();
    status.textContent = "Opening camera…";
    status.hidden = false;
    const generation = ++cameraGeneration;
    try {
      const opened = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      });
      if (generation !== cameraGeneration || document.hidden) {
        for (const track of opened.getTracks()) track.stop();
        if (generation === cameraGeneration) sheet.hidePopover();
        return;
      }
      stream = opened;
      for (const track of opened.getVideoTracks()) {
        track.addEventListener(
          "ended",
          () => {
            if (stream === opened)
              cameraError("The camera disconnected. Close and reopen it to retry.");
          },
          { once: true },
        );
      }
      video.srcObject = opened;
      await video.play();
      if (stream !== opened) return;
      status.hidden = true;
      video.hidden = false;
      capture.disabled = false;
    } catch (error) {
      if (generation !== cameraGeneration) return;
      cameraError(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Allow camera access in Android settings to take a photo."
          : "Camera unavailable. Close and reopen it to retry.",
      );
    }
  });

  const captureFailed = () => cameraError("Could not capture the photo. Close and try again.");
  capture.addEventListener("click", () => {
    if (capture.disabled || !stream) return;
    capture.disabled = true;
    const generation = cameraGeneration;
    const { clientWidth, clientHeight, videoWidth, videoHeight } = video;
    if (!clientWidth || !clientHeight || !videoWidth || !videoHeight) return captureFailed();
    // Capture the same centered crop displayed by object-fit: cover.
    const scale = Math.max(clientWidth / videoWidth, clientHeight / videoHeight);
    const width = clientWidth / scale;
    const height = clientHeight / scale;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width);
    canvas.height = Math.round(height);
    try {
      const context = canvas.getContext("2d");
      if (!context) return captureFailed();
      context.drawImage(
        video,
        (videoWidth - width) / 2,
        (videoHeight - height) / 2,
        width,
        height,
        0,
        0,
        canvas.width,
        canvas.height,
      );
      canvas.toBlob(
        (photo) => {
          if (generation !== cameraGeneration) return;
          if (!photo) return captureFailed();
          sheet.hidePopover();
          const name = "Photo-" + new Date().toISOString().replaceAll(":", "-") + ".jpg";
          addFiles([new File([photo], name, { type: "image/jpeg" })]);
        },
        "image/jpeg",
        0.9,
      );
    } catch {
      captureFailed();
    }
  });

  // Android's first-use permission prompt may pause the activity before it grants a stream.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && stream) sheet.hidePopover();
  });
  window.addEventListener("pagehide", close);

  return {
    close,
    reset() {
      close();
      pendingPicker = undefined;
    },
  };
}
