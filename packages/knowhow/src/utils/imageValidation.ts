/**
 * Image byte validation / repair shared by the loadImageAsBase64 tools, the
 * Base64ImageProcessor and the agent's provider-error recovery.
 *
 * Background: `adb exec-out screencap -p > shot.png` on a multi-display device
 * prints "[Warning] Multiple displays were found..." to stdout before the PNG.
 * The resulting file is labelled image/png but starts with text, and every
 * provider rejects it with a 400 that previously killed the agent.
 */

export type ImageKind =
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "bmp"
  | "ico"
  | "avif"
  | "svg+xml";

/** Formats every major vision provider (Anthropic, OpenAI, Gemini, xAI) accepts. */
export const PROVIDER_IMAGE_KINDS: ImageKind[] = ["png", "jpeg", "gif", "webp"];

/** How far into the bytes we look for an image that has junk in front of it. */
export const MAX_IMAGE_PREFIX_SCAN_BYTES = 4096;

function startsWithAt(buf: Buffer, offset: number, sig: number[]): boolean {
  if (offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIG = [0xff, 0xd8, 0xff];

/** Detect the binary image format starting exactly at `offset`. */
export function detectImageKindAt(
  buf: Buffer,
  offset = 0
): ImageKind | undefined {
  if (startsWithAt(buf, offset, PNG_SIG)) return "png";
  if (startsWithAt(buf, offset, JPEG_SIG)) return "jpeg";
  if (buf.length >= offset + 6) {
    const gif = buf.toString("latin1", offset, offset + 6);
    if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  }
  if (
    buf.length >= offset + 12 &&
    buf.toString("latin1", offset, offset + 4) === "RIFF" &&
    buf.toString("latin1", offset + 8, offset + 12) === "WEBP"
  ) {
    return "webp";
  }
  if (offset === 0) {
    // Weak signatures: only trusted at the very start of the file.
    if (buf.length >= 12 && buf.toString("latin1", 4, 12) === "ftypavif") {
      return "avif";
    }
    if (buf.length >= 26 && buf.toString("latin1", 0, 2) === "BM") return "bmp";
    if (startsWithAt(buf, 0, [0x00, 0x00, 0x01, 0x00]) && buf.length >= 22) {
      return "ico";
    }
  }
  return undefined;
}

export function mimeForKind(kind: ImageKind): string {
  return `image/${kind}`;
}

/** Printable preview of bytes, for error messages ("[Warning] Multiple displ…"). */
export function previewBytes(buf: Buffer, max = 120): string {
  const text = buf
    .subarray(0, max)
    .toString("latin1")
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return buf.length > max ? `${text}…` : text;
}

function looksLikeSvg(buf: Buffer): boolean {
  const head = buf.subarray(0, 1024).toString("utf8").trimStart().toLowerCase();
  return (
    head.startsWith("<svg") ||
    (head.startsWith("<?xml") && head.includes("<svg"))
  );
}

export type ImageInspection =
  | {
      ok: true;
      kind: ImageKind;
      mime: string;
      buffer: Buffer;
      /** Bytes removed from the front of the original data (0 when untouched). */
      strippedBytes: number;
      /** Printable preview of what was stripped, if anything. */
      strippedPreview?: string;
    }
  | { ok: false; reason: string };

/**
 * Validate image bytes. If the data does not start with an image signature but
 * a strong one (PNG/JPEG/GIF/WebP) appears within the first few KB, strip the
 * leading junk and return the usable image. Otherwise explain why it's invalid.
 */
export function inspectImageBuffer(
  buf: Buffer,
  opts: { allowSvg?: boolean; maxScanBytes?: number } = {}
): ImageInspection {
  if (!buf || buf.length === 0) {
    return { ok: false, reason: "the image data is empty" };
  }

  const kind = detectImageKindAt(buf, 0);
  if (kind) {
    return { ok: true, kind, mime: mimeForKind(kind), buffer: buf, strippedBytes: 0 };
  }

  if (opts.allowSvg && looksLikeSvg(buf)) {
    return { ok: true, kind: "svg+xml", mime: "image/svg+xml", buffer: buf, strippedBytes: 0 };
  }

  const limit = Math.min(
    buf.length - 1,
    opts.maxScanBytes ?? MAX_IMAGE_PREFIX_SCAN_BYTES
  );
  for (let offset = 1; offset <= limit; offset++) {
    // Only strong (multi-byte, unambiguous) signatures are searched for.
    const b = buf[offset];
    if (b !== 0x89 && b !== 0xff && b !== 0x47 && b !== 0x52) continue;
    const found = detectImageKindAt(buf, offset);
    if (found) {
      return {
        ok: true,
        kind: found,
        mime: mimeForKind(found),
        buffer: buf.subarray(offset),
        strippedBytes: offset,
        strippedPreview: previewBytes(buf.subarray(0, offset)),
      };
    }
  }

  return {
    ok: false,
    reason: `the data is not a recognised image (no PNG/JPEG/GIF/WebP signature); it starts with: "${previewBytes(
      buf
    )}"`,
  };
}

/** Human-readable note describing a repair, suitable for showing to the model. */
export function describeImageRepair(
  inspection: Extract<ImageInspection, { ok: true }>,
  source?: string
): string | undefined {
  if (!inspection.strippedBytes) return undefined;
  return `[Note: ${source ? `${source} ` : ""}had ${
    inspection.strippedBytes
  } bytes of non-image data before the ${inspection.kind.toUpperCase()} data ("${
    inspection.strippedPreview
  }"). The extra bytes were removed so the image could be used. If this came from \`adb exec-out screencap\`, pass \`-d <display id>\` to avoid the warning being captured.]`;
}

const DATA_URL_RE = /^data:([^;,]*)(?:;[^,]*)?;base64,/i;

export type DataUrlInspection =
  | { ok: true; url: string; changed: boolean; note?: string; kind: ImageKind }
  | { ok: false; reason: string }
  | { ok: "not-data-url" };

/**
 * Validate (and repair if possible) a base64 `data:` URL. Only provider-safe
 * formats (PNG/JPEG/GIF/WebP) are considered valid. The header is rewritten
 * to match the real bytes. Non data URLs are reported as `not-data-url`.
 */
export function inspectImageDataUrl(url: string): DataUrlInspection {
  if (typeof url !== "string") return { ok: "not-data-url" };
  const match = url.match(DATA_URL_RE);
  if (!match) return { ok: "not-data-url" };
  const data = url.slice(match[0].length);

  // Fast path: valid signature at the very start, decode only the head.
  const head = Buffer.from(data.slice(0, 32), "base64");
  const headKind = detectImageKindAt(head, 0);
  if (headKind && PROVIDER_IMAGE_KINDS.includes(headKind)) {
    const declared = match[1].toLowerCase().replace("image/jpg", "image/jpeg");
    const mime = mimeForKind(headKind);
    if (declared === mime) {
      return { ok: true, url, changed: false, kind: headKind };
    }
    return {
      ok: true,
      url: `data:${mime};base64,${data}`,
      changed: true,
      kind: headKind,
    };
  }

  let buf: Buffer;
  try {
    buf = Buffer.from(data, "base64");
  } catch {
    return { ok: false, reason: "the image data is not valid base64" };
  }
  const inspection = inspectImageBuffer(buf);
  if (inspection.ok === false) return { ok: false, reason: inspection.reason };
  if (!PROVIDER_IMAGE_KINDS.includes(inspection.kind)) {
    return {
      ok: false,
      reason: `${inspection.kind.toUpperCase()} images are not supported by AI providers (use PNG, JPEG, GIF or WebP)`,
    };
  }
  return {
    ok: true,
    url: `data:${inspection.mime};base64,${inspection.buffer.toString("base64")}`,
    changed: true,
    kind: inspection.kind,
    note: describeImageRepair(inspection, "This image"),
  };
}

/** Text shown to the model in place of an image that cannot be sent. */
export const IMAGE_REMOVED_PREFIX = "[Image removed:";

export function invalidImagePlaceholder(reason: string, source?: string): string {
  return `${IMAGE_REMOVED_PREFIX} ${source ? `${source}: ` : ""}${reason}. It was not sent to the model. Re-capture or convert the image to PNG/JPEG and load it again if you still need to see it.]`;
}

function isImageLikePart(p: any): boolean {
  return (
    !!p &&
    typeof p === "object" &&
    ((p.type === "image_url" && p.image_url != null) ||
      (p.type === "image" && (typeof p.data === "string" || p.source != null)))
  );
}

function looksLikeInlineImageString(text: string): boolean {
  return (
    /^data:image\/[^;]+;base64,/i.test(text.trim()) ||
    (text.length > 100 &&
      /^[A-Za-z0-9+/]+=*$/.test(text) &&
      !!detectImageKindAt(Buffer.from(text.slice(0, 32), "base64")))
  );
}

/**
 * Return a copy of `content` with every image replaced by `placeholder`, or
 * undefined if it contained no images. Handles the shapes images are persisted
 * in: multimodal arrays, JSON-stringified tool results (single image_url,
 * arrays, MCP CallToolResult) and bare data URLs / base64 strings.
 */
export function stripImagesFromContent(
  content: unknown,
  placeholder: string
): unknown | undefined {
  const replaceParts = (parts: any[]): any[] | undefined => {
    let changed = false;
    const out = parts.map((p) => {
      if (isImageLikePart(p)) {
        changed = true;
        return { type: "text", text: placeholder };
      }
      if (p?.type === "text" && typeof p.text === "string") {
        const inner = stripImagesFromContent(p.text, placeholder);
        if (inner !== undefined) {
          changed = true;
          return { type: "text", text: typeof inner === "string" ? inner : JSON.stringify(inner) };
        }
      }
      return p;
    });
    return changed ? out : undefined;
  };

  if (Array.isArray(content)) return replaceParts(content);
  if (typeof content !== "string" || !content) return undefined;

  if (looksLikeInlineImageString(content)) return placeholder;

  const trimmed = content.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) {
    const out = replaceParts(parsed);
    return out ? JSON.stringify(out) : undefined;
  }
  if (isImageLikePart(parsed)) return placeholder;
  if (parsed && Array.isArray(parsed.content)) {
    const out = replaceParts(parsed.content);
    return out ? JSON.stringify({ ...parsed, content: out }) : undefined;
  }
  return undefined;
}

/**
 * Replace images in a message list with a text placeholder. With
 * `newestOnly`, only the most recent message containing images is changed
 * (the usual culprit is the tool result that was just added). Returns the new
 * list and how many messages changed; the input array is not mutated.
 */
export function stripImagesFromMessages<
  M extends { content?: unknown }
>(
  messages: M[],
  placeholder: string,
  opts: { newestOnly?: boolean } = {}
): { messages: M[]; changed: number } {
  const out = messages.slice();
  let changed = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    const replaced = stripImagesFromContent(out[i]?.content, placeholder);
    if (replaced === undefined) continue;
    out[i] = { ...out[i], content: replaced } as M;
    changed++;
    if (opts.newestOnly) break;
  }
  return { messages: out, changed };
}
