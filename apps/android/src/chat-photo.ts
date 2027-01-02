import { MAX_INLINE_IMAGE_BYTES } from "@overseer/protocol";

export type PhotoDecoder = (part: {
  base64: string;
  first: boolean;
  last: boolean;
}) => Promise<{ preview?: string; jpeg?: string }>;

export const isPhoto = (file: File) =>
  /^image\/(?:heic|heif|jpeg|png|webp)$/i.test(file.type) ||
  /\.(?:heic|heif|jpe?g|png|webp)$/i.test(file.name);

export function readBase64(blob: Blob, name: string) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result).split(",")[1] ?? ""));
    reader.addEventListener("error", () => reject(new Error("Could not read " + name)));
    reader.readAsDataURL(blob);
  });
}

async function androidPhoto(file: File, decode: PhotoDecoder) {
  const slice = 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += slice) {
    const last = offset + slice >= file.size;
    const result = await decode({
      first: offset === 0,
      last,
      base64: await readBase64(file.slice(offset, offset + slice), file.name),
    });
    if (last) return result;
  }
  throw new Error("Empty photo");
}

async function webPhoto(file: File) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  function draw(longest: number, quality: number) {
    const scale = Math.min(1, longest / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", quality).split(",")[1];
  }
  try {
    let jpeg;
    if (file.size > MAX_INLINE_IMAGE_BYTES) {
      for (let edge = 4096; edge >= 1024; edge /= 2) {
        jpeg = draw(edge, 0.92);
        if (jpeg && jpeg.length * 0.75 <= MAX_INLINE_IMAGE_BYTES) break;
      }
    }
    return { jpeg, preview: draw(192, 0.84) };
  } finally {
    bitmap.close();
  }
}

export function createChatPhotos(decode?: PhotoDecoder) {
  const previews = new WeakMap<File, Promise<string | undefined>>();
  // Only one decoder and one source file at a time, even across successive picks.
  let queued = Promise.resolve();
  function prepare(file: File) {
    const result = queued.then(async () => {
      if (!decode) return webPhoto(file);
      try {
        return await androidPhoto(file, decode);
      } catch (error) {
        if (file.size > MAX_INLINE_IMAGE_BYTES) throw error;
        return webPhoto(file);
      }
    });
    queued = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    async fit(file: File) {
      if (file.size <= MAX_INLINE_IMAGE_BYTES || !isPhoto(file)) return file;
      const { jpeg, preview } = await prepare(file);
      if (!jpeg) throw new Error("Missing photo");
      const binary = atob(jpeg);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
      const copy = new File([bytes], file.name.replace(/\.[^.]*$/, "") + ".jpg", {
        type: "image/jpeg",
      });
      previews.set(copy, Promise.resolve(preview));
      return copy;
    },
    preview(file: File) {
      if (!previews.has(file))
        previews.set(
          file,
          prepare(file).then(
            ({ preview }) => preview,
            () => undefined,
          ),
        );
      return previews.get(file)!;
    },
  };
}

export async function showPhoto(button: HTMLButtonElement, preview: Promise<string | undefined>) {
  const encoded = await preview;
  if (!encoded || !button.isConnected) return;
  const image = new Image();
  image.alt = "";
  image.src = "data:image/jpeg;base64," + encoded;
  try {
    await image.decode();
  } catch {
    return;
  }
  const cross = document.createElement("span");
  cross.textContent = "×";
  button.className = "picked-photo";
  button.replaceChildren(image, cross);
}
