import fs from "fs";
import path from "path";
import { Tool } from "../../clients/types";
import {
  describeImageRepair,
  inspectImageBuffer,
} from "../../utils/imageValidation";

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
};

/** Load a reasonably sized image from the worker filesystem for UI/AI preview. */
export async function loadImageAsBase64(
  filePath: string,
  detail: "auto" | "low" | "high" = "auto"
): Promise<string> {
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (!stats) throw new Error(`File not found: ${filePath}`);
  if (!stats.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  if (stats.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image is too large to preview (${Math.ceil(stats.size / 1024 / 1024)} MB; maximum 15 MB)`);
  }

  const extension = path.extname(filePath).slice(1).toLowerCase();
  const extensionMimeType = MIME_TYPES[extension];
  if (!extensionMimeType) {
    throw new Error(`Unsupported image format: ${extension || "unknown"}`);
  }

  const raw = await fs.promises.readFile(filePath);
  // Trust the bytes, not the extension. A file with text in front of the image
  // (e.g. adb's "[Warning] Multiple displays..." captured by `exec-out
  // screencap`) is repaired; anything else that isn't an image is an error the
  // model can read, instead of a payload every AI provider rejects with a 400.
  const inspection = inspectImageBuffer(raw, {
    allowSvg: extensionMimeType === "image/svg+xml",
  });
  if (inspection.ok === false) {
    throw new Error(`Not a valid image file: ${filePath}: ${inspection.reason}`);
  }
  const note = describeImageRepair(inspection, filePath);
  return JSON.stringify({
    type: "image_url",
    image_url: {
      url: `data:${inspection.mime};base64,${inspection.buffer.toString("base64")}`,
      detail,
    },
    ...(note ? { note } : {}),
  });
}

export const loadImageAsBase64Definition: Tool = {
  type: "function",
  function: {
    name: "loadImageAsBase64",
    description: "Load an image from the worker filesystem and return it as a base64 data URL for previewing.",
    parameters: {
      type: "object",
      positional: true,
      properties: {
        filePath: { type: "string", description: "Absolute or workspace-relative image path" },
        detail: { type: "string", enum: ["auto", "low", "high"], description: "Image detail hint" },
      },
      required: ["filePath"],
    },
  },
};
