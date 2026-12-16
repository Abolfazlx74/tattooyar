import { removeBackground } from "@imgly/background-removal";

const MAX_DIMENSION = 1536;

async function prepareImageBlob(blob) {
  if (
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return blob;
  }

  const bitmap = await createImageBitmap(blob);
  try {
    const { width, height } = bitmap;
    if (width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
      return blob;
    }

    const scale = MAX_DIMENSION / Math.max(width, height);
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return blob;
    }

    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

self.addEventListener("message", async (event) => {
  const { id, file, publicPath } = event.data || {};
  if (!id || !file) return;

  try {
    const preparedFile = await prepareImageBlob(file);

    const output = await removeBackground(preparedFile, {
      publicPath,
      model: "medium",
      device: "cpu",
      output: {
        format: "image/png",
        quality: 1,
      },
      progress: (key, current, total) => {
        self.postMessage({
          type: "progress",
          id,
          progress: { key, current, total },
        });
      },
    });

    if (!(output instanceof Blob) || output.size === 0) {
      throw new Error("خروجی مدل خالی است.");
    }

    self.postMessage({ type: "done", id, blob: output });
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message:
        error instanceof Error ? error.message : String(error || "خطای نامشخص"),
    });
  }
});
