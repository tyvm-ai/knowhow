import * as fs from "fs";
import * as path from "path";
import { Message } from "../clients/types";
import { MessageProcessorFunction } from "../services/MessageProcessor";
import { ToolsService } from "../services";
import {
  describeImageRepair,
  inspectImageBuffer,
  inspectImageDataUrl,
  invalidImagePlaceholder,
  IMAGE_REMOVED_PREFIX,
} from "../utils/imageValidation";

interface ImageContent {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "auto" | "low" | "high";
  };
}

interface TextContent {
  type: "text";
  text: string;
}

/**
 * Regex that matches common image file paths (absolute, relative, or just filenames)
 * ending in a known image extension.
 */
const IMAGE_PATH_REGEX =
  /(?:^|[\s"'(,\[{])([^\s"'(,\[{]*?\.(?:png|jpe?g|gif|webp|bmp|svg))(?=$|[\s"'),\]}])/gi;

const IMAGE_EXTENSIONS = ["png", "jpeg", "jpg", "gif", "webp", "bmp", "svg"];

/**
 * Sentinel prefix used to identify image-path hint blocks injected by this processor.
 * Any existing hint block starting with this prefix is stripped before re-evaluation,
 * ensuring the hint is idempotent and never duplicated across processor invocations.
 */
const TIP_SENTINEL = "[TIP: An image file path was detected:";
const TIP_SENTINEL_MULTI = "[TIP: Image file paths were detected.";

/**
 * Sniffs the real image format from the first bytes of base64 data.
 * Returns a subtype ("png" | "jpeg" | "gif" | "webp") or undefined if unknown.
 */
export function sniffBase64ImageType(base64: string): string | undefined {
  if (typeof base64 !== "string" || base64.length < 16) return undefined;
  let bytes: Buffer;
  try {
    // 24 base64 chars -> 18 bytes, enough for every signature below
    bytes = Buffer.from(base64.slice(0, 24), "base64");
  } catch {
    return undefined;
  }
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (bytes.length >= 4 && bytes.toString("latin1", 0, 4) === "GIF8") {
    return "gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  return undefined;
}

/**
 * If a base64 data URL declares a media type that doesn't match its actual
 * bytes (e.g. PNG bytes labelled image/jpeg), rewrite the header so it matches.
 * Providers like Anthropic reject mismatched media types with a 400, which
 * poisons the whole conversation. Non-data URLs are returned unchanged.
 */
export function correctImageDataUrl(url: string): string {
  if (typeof url !== "string") return url;
  const match = url.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,/);
  if (!match) return url;
  const data = url.slice(match[0].length);
  const actual = sniffBase64ImageType(data);
  if (!actual) return url;
  const declared = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase();
  if (declared === actual) return url;
  return `data:image/${actual};base64,${data}`;
}

export class Base64ImageProcessor {
  private imageDetail: "auto" | "low" | "high" = "auto";
  private supportedFormats = ["png", "jpeg", "jpg", "gif", "webp"];

  constructor(toolsService?: ToolsService) {
    this.registerTool(toolsService);
  }

  /**
   * Validate an image_url part before it reaches a provider. Data URLs whose
   * bytes are not a real PNG/JPEG/GIF/WebP are repaired when the image can be
   * recovered (e.g. text in front of the PNG, wrong mime label) and otherwise
   * replaced with a text part explaining why, so one bad image can't make every
   * later request fail with a 400. Non-data URLs (http/https) pass through.
   */
  sanitizeImagePart(part: any): any[] {
    if (!part || part.type !== "image_url" || typeof part.image_url?.url !== "string") {
      return [part];
    }
    const note = typeof part.note === "string" ? part.note : undefined;
    const { note: _ignored, ...cleanPart } = part;
    const result = inspectImageDataUrl(part.image_url.url);
    if (result.ok === "not-data-url") {
      return note ? [cleanPart, { type: "text", text: note }] : [cleanPart];
    }
    if (result.ok === false) {
      return [{ type: "text", text: invalidImagePlaceholder(result.reason) }];
    }
    const image = result.changed
      ? { ...cleanPart, image_url: { ...cleanPart.image_url, url: result.url } }
      : cleanPart;
    const notes = [note, result.note].filter(Boolean) as string[];
    return [image, ...notes.map((text) => ({ type: "text", text }))];
  }

  private isBase64Image(text: string): {
    isImage: boolean;
    mimeType?: string;
    data?: string;
  } {
    // Check for data URL format: data:image/type;base64,actualdata
    const dataUrlPattern = /^data:image\/([a-zA-Z]+);base64,(.+)$/;
    const match = text.match(dataUrlPattern);

    if (match) {
      const [, mimeType, data] = match;
      if (this.supportedFormats.includes(mimeType.toLowerCase())) {
        // Trust the bytes over the declared label when they disagree
        return {
          isImage: true,
          mimeType: sniffBase64ImageType(data) || mimeType,
          data,
        };
      }
    }

    // Check for plain base64 that might be an image
    // This is a heuristic - look for long base64 strings that might be images
    const base64Pattern = /^[A-Za-z0-9+/]+=*$/;
    if (base64Pattern.test(text) && text.length > 100) {
      // Try to detect image type from base64 header
      const header = text.substring(0, 50);
      try {
        const decoded = atob(header);
        // Check for common image file signatures
        if (decoded.startsWith("\x89PNG")) {
          return { isImage: true, mimeType: "png", data: text };
        } else if (decoded.startsWith("\xFF\xD8\xFF")) {
          return { isImage: true, mimeType: "jpeg", data: text };
        } else if (
          decoded.startsWith("GIF87a") ||
          decoded.startsWith("GIF89a")
        ) {
          return { isImage: true, mimeType: "gif", data: text };
        } else if (decoded.startsWith("RIFF") && decoded.includes("WEBP")) {
          return { isImage: true, mimeType: "webp", data: text };
        }
      } catch (e) {
        // Not valid base64 or not an image
      }
    }

    return { isImage: false };
  }

  private convertBase64ToImageContent(text: string): ImageContent | null {
    const detection = this.isBase64Image(text);

    if (!detection.isImage) {
      return null;
    }

    const dataUrl = detection.data!.startsWith("data:")
      ? detection.data
      : `data:image/${detection.mimeType};base64,${detection.data}`;

    return {
      type: "image_url",
      image_url: {
        url: dataUrl,
        detail: this.imageDetail,
      },
    };
  }

  private processMessageContent(message: Message): void {
    if (typeof message.content === "string") {
      const imageContent = this.convertBase64ToImageContent(message.content);
      if (imageContent) {
        // Convert string content to multimodal array
        message.content = [imageContent];
      }
    } else if (Array.isArray(message.content)) {
      // Process each content item
      const newContent: (TextContent | ImageContent)[] = [];

      for (const item of message.content) {
        if (item.type === "text" && item.text) {
          const imageContent = this.convertBase64ToImageContent(item.text);
          if (imageContent) {
            newContent.push(imageContent);
          } else {
            newContent.push(item as TextContent);
          }
        } else if (
          item &&
          (item as any).type === "image_url" &&
          typeof (item as any).image_url?.url === "string"
        ) {
          newContent.push(...this.sanitizeImagePart(item));
        } else {
          newContent.push(item as TextContent | ImageContent);
        }
      }

      message.content = newContent;
    }
  }

  /**
   * Finds all image file paths mentioned in a text string.
   * Returns deduplicated list of paths like "/tmp/screenshot.png" or "screenshot.jpg".
   */
  private findImageFilePaths(text: string): string[] {
    const found: string[] = [];
    const seen = new Set<string>();
    IMAGE_PATH_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMAGE_PATH_REGEX.exec(text)) !== null) {
      const filePath = match[1];
      if (filePath && !seen.has(filePath)) {
        seen.add(filePath);
        found.push(filePath);
      }
    }
    return found;
  }

  /**
   * Appends a hint to a text string if image file paths are detected.
   * The hint tells the model it can use loadImageAsBase64 to view the image.
   */
  private addImagePathHint(text: string): string {
    // If a hint was already injected into this text, leave it unchanged.
    // Since we only process the last message per call, a hint is added once
    // and then the message becomes historical — it is never processed again.
    if (text.includes(TIP_SENTINEL) || text.includes(TIP_SENTINEL_MULTI)) {
      return text;
    }

    const paths = this.findImageFilePaths(text);
    if (paths.length === 0) return text;

    const hints = paths.map(
      (p) =>
        `loadImageAsBase64("${p}") to view the image at ${p}`
    );

    const hintBlock =
      paths.length === 1
        ? `\n\n[TIP: An image file path was detected: ${paths[0]}. Use the \`loadImageAsBase64\` tool with this path to load and view the image: ${hints[0]}]`
        : `\n\n[TIP: Image file paths were detected. Use the \`loadImageAsBase64\` tool to load and view them:\n${hints.map((h) => `  - ${h}`).join("\n")}]`;

    return text + hintBlock;
  }

  /**
   * Applies image path hints to a message's text content items.
   */
  private applyImagePathHintsToMessage(message: Message): void {
    if (typeof message.content === "string") {
      message.content = this.addImagePathHint(message.content);
    } else if (Array.isArray(message.content)) {
      for (const item of message.content) {
        if (item && (item as TextContent).type === "text" && typeof (item as TextContent).text === "string") {
          (item as TextContent).text = this.addImagePathHint((item as TextContent).text);
        }
      }
    }
  }

  private processToolCallArguments(message: Message): void {
    if (message.tool_calls) {
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.arguments) {
          try {
            const args = JSON.parse(toolCall.function.arguments);
            let modified = false;

            // Recursively check all string values in arguments
            const processValue = (obj: any): any => {
              if (typeof obj === "string") {
                const detection = this.isBase64Image(obj);
                if (detection.isImage) {
                  modified = true;
                  const dataUrl = detection.data!.startsWith("data:")
                    ? detection.data
                    : `data:image/${detection.mimeType};base64,${detection.data}`;
                  return `[CONVERTED TO IMAGE: ${dataUrl.substring(0, 50)}...]`;
                }
                return obj;
              } else if (Array.isArray(obj)) {
                return obj.map(processValue);
              } else if (obj && typeof obj === "object") {
                const result = {};
                for (const [key, value] of Object.entries(obj)) {
                  result[key] = processValue(value);
                }
                return result;
              }
              return obj;
            };

            const processedArgs = processValue(args);
            if (modified) {
              toolCall.function.arguments = JSON.stringify(processedArgs);
            }
          } catch (e) {
            // Arguments are not valid JSON, treat as string
            const detection = this.isBase64Image(toolCall.function.arguments);
            if (detection.isImage) {
              const dataUrl = detection.data!.startsWith("data:")
                ? detection.data
                : `data:image/${detection.mimeType};base64,${detection.data}`;
              toolCall.function.arguments = `[CONVERTED TO IMAGE: ${dataUrl.substring(
                0,
                50
              )}...]`;
            }
          }
        }
      }
    }
  }

  private isUsableImageUrl(url: unknown): url is string {
    if (typeof url !== "string") return false;

    // Data URLs are only usable when they contain an image format this processor
    // recognizes. In particular, reject TokenCompressor placeholders that happen
    // to be located inside an otherwise valid-looking image_url content part.
    if (url.startsWith("data:")) {
      return this.isBase64Image(url).isImage;
    }

    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  /**
   * Turns a parsed tool response into a flat list of candidate content parts,
   * converting MCP-style parts into the provider-ready OpenAI shape:
   *   - `{content:[...]}` (MCP CallToolResult) -> its content array
   *   - `{type:"image", data, mimeType}` -> `{type:"image_url", image_url:{url:"data:..."}}`
   */
  private normalizeToolParts(parsed: unknown): any[] {
    let parts: any[];
    if (Array.isArray(parsed)) {
      parts = parsed;
    } else if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { content?: unknown }).content) &&
      !(parsed as { type?: unknown }).type
    ) {
      parts = (parsed as { content: any[] }).content;
    } else {
      parts = [parsed];
    }

    return parts.map((p) => {
      if (
        p &&
        p.type === "image" &&
        typeof p.data === "string" &&
        p.data.length > 0
      ) {
        // Prefer the type sniffed from the bytes; a declared mimeType can lie
        // (e.g. PNG screenshots labelled image/jpeg), which providers reject.
        const sniffed = sniffBase64ImageType(p.data);
        const mimeType = sniffed
          ? `image/${sniffed}`
          : typeof p.mimeType === "string" && p.mimeType.startsWith("image/")
          ? p.mimeType
          : "image/png";
        const url = p.data.startsWith("data:")
          ? p.data
          : `data:${mimeType};base64,${p.data}`;
        return {
          type: "image_url",
          image_url: { url, detail: this.imageDetail },
        };
      }
      return p;
    }).flatMap((p) => this.sanitizeImagePart(p));
  }

  private processToolMessageContent(message: Message): void {
    // Tool results persisted after a previous request are already multimodal
    // arrays; still repair mislabelled data URLs (e.g. PNG bytes tagged jpeg).
    if (Array.isArray(message.content)) {
      message.content = this.normalizeToolParts(message.content) as any;
      return;
    }
    // Tool messages have string content that might be a JSON string containing image data
    if (typeof message.content === "string" && message.content.trim()) {
      try {
        // Try to parse as JSON
        const parsed = JSON.parse(message.content);

        // Normalize the parsed value into an array of candidate parts so we can
        // handle BOTH shapes a tool might return:
        //   1. a single image_url object:  {type:"image_url", image_url:{url}}
        //   2. an array of parts:          [{type:"image_url", image_url:{url}}, {type:"text", ...}]
        // (Computer-use screenshot tools and loadWebpage return the array form,
        //  which the single-object check above previously missed — leaving the
        //  model to see a raw base64 JSON string instead of an actual image.)
        //   3. a raw MCP CallToolResult: {content:[{type:"text",text},{type:"image",data,mimeType}]}
        //      (remote MCP servers / workers such as the Android companion's
        //       computerUseScreenshot return this; ToolsService stringifies it).
        const candidates = this.normalizeToolParts(parsed);
        const isImagePart = (p: any) =>
          p &&
          p.type === "image_url" &&
          this.isUsableImageUrl(p.image_url?.url);
        const isTextPart = (p: any) =>
          p && p.type === "text" && typeof p.text === "string";
        const hasInvalidImagePart = candidates.some(
          (p: any) => p?.type === "image_url" && !isImagePart(p)
        );

        // Only rewrite content containing valid provider-ready images. If an
        // image URL was compressed or is malformed, preserve the JSON as text so
        // the agent can inspect/expand it instead of failing the next API call.
        // A removed (unrecoverable) image also rewrites the content so the raw
        // base64 never reaches the model as text.
        const hasRemovedImage = candidates.some(
          (p: any) => isTextPart(p) && p.text.startsWith(IMAGE_REMOVED_PREFIX)
        );
        if (
          !hasInvalidImagePart &&
          (candidates.some(isImagePart) || hasRemovedImage)
        ) {
          message.content = candidates.filter(
            (p) => isImagePart(p) || isTextPart(p)
          );
        }
      } catch (e) {
        // Not JSON, check if it's a plain base64 string (only if still a string)
        if (typeof message.content === "string") {
          const imageContent = this.convertBase64ToImageContent(message.content);
          if (imageContent) {
            message.content = [imageContent];
          }
        }
      }
    }
  }

  createProcessor(): MessageProcessorFunction {
    return (originalMessages: Message[], modifiedMessages: Message[]) => {
      const lastIndex = modifiedMessages.length - 1;
      if (lastIndex < 0) return;

      const lastMessage = modifiedMessages[lastIndex];

      // Every request starts with a fresh clone of the persisted thread. Normalize
      // all images: parallel calls can place another tool result after an image,
      // while historical image results remain persisted as JSON strings.
      for (const message of modifiedMessages) {
        if (message.role === "user") {
          this.processMessageContent(message);
        }
        if (message.role === "tool") {
          this.processToolMessageContent(message);
        }
      }

      // Add path hints only to the newest message. Re-appending hints to history
      // would multiply them and invalidate the provider's prompt cache.
      if (lastMessage.role === "tool") {
        // After processing tool content (which may not convert to image if it's plain text
        // describing a screenshot path), add hints for any image file paths found in the text.
        this.applyImagePathHintsToMessage(lastMessage);
      }

      // Also apply hints to assistant messages — e.g. when an assistant message
      // contains the result of a screenshot tool that returned a file path.
      if (lastMessage.role === "assistant") {
        this.applyImagePathHintsToMessage(lastMessage);
      }

      // Process tool calls in any message
      this.processToolCallArguments(lastMessage);
    };
  }

  setImageDetail(detail: "auto" | "low" | "high"): void {
    this.imageDetail = detail;
  }

  setSupportedFormats(formats: string[]): void {
    this.supportedFormats = formats;
  }

  /**
   * Registers the loadImageAsBase64 tool with the ToolsService
   */
  registerTool(toolsService?: ToolsService): void {
    if (toolsService) {
      const toolDefinition = {
        type: "function" as const,
        function: {
          name: "loadImageAsBase64",
          description:
            "Load an image file from a file path and return it as a base64 data URL. This enables you to view and analyze images from the filesystem. Use this when the user provides a screenshot path or asks you to look at an image file.",
          parameters: {
            type: "object",
            positional: true,
            properties: {
              filePath: {
                type: "string",
                description: "The absolute or relative path to the image file",
              },
              detail: {
                type: "string",
                description:
                  "The level of detail for image analysis. Options: 'auto' (default), 'low' (faster, less detail), 'high' (slower, more detail)",
              },
            },
            required: ["filePath"],
          },
        },
      };

      toolsService.addTools([toolDefinition]);
      toolsService.addFunctions({
        loadImageAsBase64: async (
          filePath: string,
          detail?: "auto" | "low" | "high"
        ) => {
          return await this.loadImageAsBase64(filePath, detail);
        },
      });
    }
  }

  /**
   * Loads an image from a file path and returns it as a base64 data URL
   */
  private async loadImageAsBase64(
    filePath: string,
    detail: "auto" | "low" | "high" = "auto"
  ): Promise<string> {
    try {
      // Check if file exists
      if (!fs.existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
      }

      // Get file stats to verify it's a file
      const stats = fs.statSync(filePath);
      if (!stats.isFile()) {
        throw new Error(`Path is not a file: ${filePath}`);
      }

      // Detect MIME type from file extension
      const ext = path.extname(filePath).toLowerCase().replace(".", "");
      const mimeTypeMap: { [key: string]: string } = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        bmp: "image/bmp",
        svg: "image/svg+xml",
      };

      const mimeType = mimeTypeMap[ext];
      if (!mimeType) {
        throw new Error(
          `Unsupported image format: ${ext}. Supported formats: ${Object.keys(
            mimeTypeMap
          ).join(", ")}`
        );
      }

      // Check if format is supported
      const simpleType = ext === "jpg" ? "jpeg" : ext;
      if (!this.supportedFormats.includes(simpleType)) {
        throw new Error(
          `Image format ${ext} is not in supported formats: ${this.supportedFormats.join(
            ", "
          )}`
        );
      }

      // Read the file and trust its bytes over the extension. Leading junk
      // (e.g. adb's multi-display warning captured by `exec-out screencap`)
      // is stripped; non-images fail here instead of 400ing the provider.
      const inspection = inspectImageBuffer(fs.readFileSync(filePath));
      if (inspection.ok === false) {
        throw new Error(`Not a valid image file: ${inspection.reason}`);
      }
      if (!this.supportedFormats.includes(inspection.kind)) {
        throw new Error(
          `Image data is ${inspection.kind}, which is not in supported formats: ${this.supportedFormats.join(", ")}`
        );
      }
      const note = describeImageRepair(inspection, filePath);
      const dataUrl = `data:${inspection.mime};base64,${inspection.buffer.toString("base64")}`;

      // Return in a format that indicates this is an image
      // The Base64ImageDetector will convert this to proper image content
      return JSON.stringify({
        type: "image_url",
        image_url: {
          url: dataUrl,
          detail: detail || this.imageDetail,
        },
        ...(note ? { note } : {}),
      });
    } catch (error) {
      throw new Error(`Failed to load image: ${error.message}`);
    }
  }
}

// Global instance
export const globalBase64ImageDetector = new Base64ImageProcessor();
