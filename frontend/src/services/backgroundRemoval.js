import { removeBackground } from "@imgly/background-removal";

const MAX_DIMENSION = 1536;

let sharedWorker = null;
let workerDisabled = false;
let requestCounter = 0;
const pendingRequests = new Map();

function getLocalPublicPath() {
  const base = import.meta.env.BASE_URL || "/";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  return new URL(`${normalizedBase}bg-removal-data/`, window.location.origin).href;
}

async function prepareImageOnMainThread(file) {
  if (typeof createImageBitmap !== "function") {
    return file;
  }

  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = bitmap;
    if (width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
      return file;
    }

    const scale = MAX_DIMENSION / Math.max(width, height);
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return file;
    }

    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    return await new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob || file), "image/png");
    });
  } finally {
    bitmap.close();
  }
}

function getWorker() {
  if (
    workerDisabled ||
    typeof Worker === "undefined" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return null;
  }

  if (sharedWorker) {
    return sharedWorker;
  }

  try {
    const worker = new Worker(
      new URL("./bgRemoval.worker.js", import.meta.url),
      { type: "module" }
    );

    worker.addEventListener("message", (event) => {
      const { type, id, progress, blob, message } = event.data || {};
      const entry = pendingRequests.get(id);
      if (!entry) return;

      if (type === "progress") {
        entry.onProgress?.(progress);
        return;
      }

      pendingRequests.delete(id);
      if (type === "done") {
        entry.resolve(blob);
      } else {
        entry.reject(new Error(message || "پردازش در Worker ناموفق بود."));
      }
    });

    worker.addEventListener("error", (event) => {
      console.warn(
        "[bgRemoval] Worker error, falling back to main thread:",
        event.message
      );
      workerDisabled = true;
      sharedWorker = null;
      worker.terminate();

      for (const [id, entry] of pendingRequests.entries()) {
        pendingRequests.delete(id);
        entry.reject(new Error("__WORKER_FALLBACK__"));
      }
    });

    sharedWorker = worker;
    return sharedWorker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

async function runInMainThread(file, publicPath, onProgress) {
  const preparedFile = await prepareImageOnMainThread(file);

  const output = await removeBackground(preparedFile, {
    publicPath,
    model: "medium",
    device: "cpu",
    output: {
      format: "image/png",
      quality: 1,
    },
    progress: (key, current, total) => {
      onProgress?.({ key, current, total });
    },
  });

  if (!(output instanceof Blob) || output.size === 0) {
    throw new Error("خروجی مدل خالی است.");
  }

  return output;
}

export async function removeTattooBackground(file, onProgress) {
  if (!(file instanceof Blob) || !file.type.startsWith("image/")) {
    throw new Error("یک فایل تصویر معتبر انتخاب کنید.");
  }

  const publicPath = getLocalPublicPath();
  const worker = getWorker();

  if (worker) {
    try {
      return await new Promise((resolve, reject) => {
        const id = ++requestCounter;
        pendingRequests.set(id, { resolve, reject, onProgress });
        worker.postMessage({ id, file, publicPath });
      });
    } catch (error) {
      if (error instanceof Error && error.message === "__WORKER_FALLBACK__") {
        return runInMainThread(file, publicPath, onProgress);
      }
      throw error;
    }
  }

  return runInMainThread(file, publicPath, onProgress);
}
