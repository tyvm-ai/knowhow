/**
 * Normalized provider errors.
 *
 * Each client catches its SDK/HTTP error and passes it through
 * `normalizeProviderError(provider, err)`. Errors we recognise become a
 * `ProviderError` with a stable `kind`, so callers (BaseAgent) can branch on
 * `kind` instead of string-matching each provider's wording. Unrecognised
 * errors are returned unchanged, so existing behaviour is preserved.
 *
 * The message of a ProviderError is the original message, so existing
 * `String(err).includes("429")`-style checks keep working.
 */

export type ProviderErrorKind =
  /** The provider could not decode/accept an image in the request. */
  "invalid_image";

export class ProviderError extends Error {
  readonly isProviderError = true;
  readonly kind: ProviderErrorKind;
  readonly provider: string;
  readonly status?: number;
  /** Provider's own error code when available (e.g. "invalid_image_format"). */
  readonly code?: string;
  /** Short, human-readable provider message (e.g. "Could not process image"). */
  readonly providerMessage: string;
  /** Request paths the provider blamed, when reported (Anthropic `details.paths`). */
  readonly paths?: string[];
  readonly cause?: unknown;

  constructor(opts: {
    kind: ProviderErrorKind;
    provider: string;
    message: string;
    providerMessage: string;
    status?: number;
    code?: string;
    paths?: string[];
    cause?: unknown;
  }) {
    super(opts.message);
    this.name = "ProviderError";
    this.kind = opts.kind;
    this.provider = opts.provider;
    this.status = opts.status;
    this.code = opts.code;
    this.providerMessage = opts.providerMessage;
    this.paths = opts.paths;
    this.cause = opts.cause;
  }
}

/**
 * True when `err` is a normalized ProviderError (optionally of `kind`).
 * Duck-typed so it also works across duplicated module copies / bundles.
 */
export function isProviderError(
  err: unknown,
  kind?: ProviderErrorKind
): err is ProviderError {
  const e = err as any;
  return (
    !!e &&
    typeof e === "object" &&
    (e instanceof ProviderError || e.isProviderError === true) &&
    (!kind || e.kind === kind)
  );
}

/**
 * Bad-image wording seen from each provider (all HTTP 400), verified against
 * the real APIs with a PNG that had adb's warning text in front of it:
 *   anthropic: "Could not process image" (details.error_code media_processing_failed)
 *   openai:    "You uploaded an unsupported image..." (code invalid_image_format)
 *   gemini:    "Unable to process input image..." (status INVALID_ARGUMENT)
 *   xai:       "Downloaded response does not contain a valid JPG, PNG, WebP, or ICO image."
 * Plus documented size/shape limits. Used as the fallback for clients without
 * structured codes (OpenAI-compatible HTTP providers, the knowhow proxy).
 */
const IMAGE_ERROR_PATTERNS: RegExp[] = [
  /could not process image/i,
  /media_processing_failed/i,
  /unsupported image/i,
  /invalid_image(?:_format|_url)?\b|image_parse_error|invalid image/i,
  /unable to process input image/i,
  /does not contain a valid [a-z ,]*image/i,
  /image exceeds .*maximum/i,
  /image dimensions exceed/i,
  /image (?:is )?too large/i,
];

const IMAGE_ERROR_CODES = new Set([
  "media_processing_failed",
  "invalid_image_format",
  "invalid_image",
  "invalid_image_url",
  "image_parse_error",
]);

function safeJson(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function statusOf(err: any): number | undefined {
  const s = err?.status ?? err?.response?.status ?? err?.statusCode;
  if (typeof s === "number") return s;
  // xAI Responses / HttpClient streaming throw plain Errors: "... error: 400 {...}"
  const m = String(err?.message ?? "").match(/\b(4\d\d|5\d\d)\b/);
  return m ? Number(m[1]) : undefined;
}

/** Pull the provider's own code/message/paths out of the known SDK shapes. */
function extractDetails(err: any): {
  code?: string;
  message?: string;
  paths?: string[];
} {
  // Anthropic SDK: err.error = { type, error: { type, message, details } }
  const anthropic = err?.error?.error;
  if (anthropic && typeof anthropic === "object") {
    return {
      code: anthropic.details?.error_code ?? anthropic.type,
      message: anthropic.message,
      paths: Array.isArray(anthropic.details?.paths)
        ? anthropic.details.paths
        : undefined,
    };
  }
  // OpenAI SDK: err.code / err.error = { message, code }; xAI: err.error = "text"
  if (err?.error && typeof err.error === "object") {
    return {
      code: err.code ?? err.error.code ?? undefined,
      message: err.error.message,
    };
  }
  if (typeof err?.error === "string") {
    return { code: err.code ?? undefined, message: err.error };
  }
  // HttpError: parsed body
  const body = err?.body?.error ?? err?.body;
  if (body && typeof body === "object") {
    return {
      code: body.code ?? undefined,
      message: typeof body.message === "string" ? body.message : undefined,
    };
  }
  // Gemini ApiError: message is a JSON body {"error":{"code","message","status"}}
  const raw = String(err?.message ?? "");
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      const inner = parsed?.error ?? parsed;
      if (inner && typeof inner === "object") {
        return {
          code: typeof inner.code === "string" ? inner.code : inner.status,
          message:
            typeof inner.message === "string"
              ? inner.message
              : typeof inner.details === "string"
              ? inner.details
              : undefined,
        };
      }
    } catch {
      // not JSON
    }
  }
  return {};
}

function firstSentence(text: string): string {
  const t = text.trim().replace(/^"+|"+$/g, "");
  const m = t.match(/^(.*?[.!?])(\s|$)/);
  return (m ? m[1] : t).slice(0, 200);
}

/**
 * Classify `err` from `provider`. Returns a ProviderError for recognised
 * failures, otherwise the original error untouched.
 */
export function normalizeProviderError(provider: string, err: unknown): unknown {
  if (err == null || typeof err !== "object") return err;
  if (isProviderError(err)) return err;
  const e = err as any;
  // Never reclassify aborts/timeouts.
  if (e.name === "AbortError" || e.name === "TimeoutError") return err;

  const status = statusOf(e);
  const details = extractDetails(e);
  const code = typeof details.code === "string" ? details.code : undefined;
  const text = [e.message, details.message, safeJson(e.error), safeJson(e.body)]
    .filter(Boolean)
    .join(" ");

  const isClientError =
    status === undefined || status === 400 || status === 413 || status === 422;
  // The knowhow proxy currently reports upstream failures as 500 with the
  // provider message in `details`; still classify those by wording.
  const proxied = provider === "knowhow";
  const imageByCode = !!code && IMAGE_ERROR_CODES.has(code);
  const imageByText = IMAGE_ERROR_PATTERNS.some((re) => re.test(text));

  if ((isClientError || proxied) && (imageByCode || imageByText)) {
    const providerMessage = String(details.message || e.message || "");
    return new ProviderError({
      kind: "invalid_image",
      provider,
      status,
      code,
      paths: details.paths,
      message: String(e.message ?? providerMessage),
      providerMessage: firstSentence(providerMessage),
      cause: err,
    });
  }
  return err;
}
