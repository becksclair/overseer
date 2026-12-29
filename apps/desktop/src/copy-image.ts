/** The clipboard takes only PNG. Chromium decodes every picture that the chat can show. */
export async function copyImage({ bytes, mime }: { bytes: ArrayBuffer; mime: string }) {
  try {
    const picture = await createImageBitmap(new Blob([bytes], { type: mime }));
    const canvas = new OffscreenCanvas(picture.width, picture.height);
    canvas.getContext("2d")!.drawImage(picture, 0, 0);
    const png = await canvas.convertToBlob({ type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  } catch {
    throw new Error("Not copied. Save the picture instead.");
  }
  return "Copied";
}
