const extensions: Record<string, readonly string[]> = {
  "image/avif": ["avif"],
  "image/gif": ["gif"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/svg+xml": ["svg"],
  "image/webp": ["webp"],
  "video/mp4": ["mp4", "m4v"],
  "video/ogg": ["ogv"],
  "video/quicktime": ["mov"],
  "video/webm": ["webm"],
};
/** File systems take 255 bytes. This leaves room for a number. */
const MOST_BYTES = 240;

/** The title as a file name that fits the type. */
export function mediaFileName(title: string, mime = "") {
  // oxlint-disable-next-line no-control-regex -- No file system shows these.
  const name = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  const known = extensions[mime] ?? [];
  const own = known.find((extension) => name.toLowerCase().endsWith(`.${extension}`));
  const extension = own ? name.slice(-own.length - 1) : known[0] ? `.${known[0]}` : "";
  const stem = [...(own ? name.slice(0, -own.length - 1) : name)];
  while (new TextEncoder().encode(stem.join("") + extension).length > MOST_BYTES) stem.pop();
  return (stem.join("") || "Overseer") + extension;
}
