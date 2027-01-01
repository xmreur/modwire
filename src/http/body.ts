import { BadRequestError, PayloadTooLargeError } from "../core/errors.ts";

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);

/** Default maximum request body size: 1 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export interface ParseBodyOptions {
  /**
   * Maximum allowed request body size in bytes (default: `1048576` / 1 MiB).
   * Pass `Infinity` to disable the limit.
   */
  readonly maxBodyBytes?: number;
}

const textDecoder = new TextDecoder();

/**
 * Streams a `Request` body into a `Uint8Array` while enforcing `maxBodyBytes`.
 * Cancels the underlying stream immediately if the limit is exceeded so
 * oversized or chunked payloads cannot exhaust memory.
 */
async function readBoundedBytes(
  request: Request,
  maxBodyBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const enforceLimit = Number.isFinite(maxBodyBytes) && maxBodyBytes >= 0;

  // Fast-path: reject declared Content-Length before reading any bytes
  const contentLengthHeader = request.headers.get("content-length");
  if (enforceLimit && contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      throw new PayloadTooLargeError(
        `Request body exceeds maximum allowed size of ${maxBodyBytes} bytes`,
        { maxBodyBytes, contentLength: declared },
      );
    }
  }

  const stream = request.body;
  if (!stream) {
    return new Uint8Array(new ArrayBuffer(0));
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (enforceLimit && totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(
          `Request body exceeds maximum allowed size of ${maxBodyBytes} bytes`,
          { maxBodyBytes },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function parseRequestBody(
  request: Request,
  options: ParseBodyOptions = {},
): Promise<unknown> {
  if (
    BODYLESS_METHODS.has(request.method.toUpperCase()) ||
    request.body === null
  ) {
    return undefined;
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength === "0") {
    return undefined;
  }

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const mime = contentType.split(";")[0]?.trim() ?? "";

  const bytes = await readBoundedBytes(request, maxBodyBytes);

  if (mime === "application/json" || mime.endsWith("+json")) {
    const text = textDecoder.decode(bytes);
    if (text.trim().length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new BadRequestError(
        "Invalid JSON request body",
        { reason: err instanceof Error ? err.message : String(err) },
        "INVALID_JSON",
      );
    }
  }

  if (mime === "application/x-www-form-urlencoded") {
    const text = textDecoder.decode(bytes);
    const params = new URLSearchParams(text);
    const record: Record<string, string | string[]> = {};
    for (const [key, value] of params.entries()) {
      const existing = record[key];
      if (existing === undefined) {
        record[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        record[key] = [existing, value];
      }
    }
    return record;
  }

  if (mime === "multipart/form-data") {
    // Parse from the already-bounded bytes using the original Content-Type boundary
    const boundedResponse = new Response(bytes, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    });
    try {
      return await boundedResponse.formData();
    } catch (err) {
      throw new BadRequestError(
        "Invalid multipart/form-data request body",
        { reason: err instanceof Error ? err.message : String(err) },
        "INVALID_MULTIPART",
      );
    }
  }

  if (mime.startsWith("text/")) {
    return textDecoder.decode(bytes);
  }

  // Fallback for unknown/binary content types
  if (mime === "") {
    if (bytes.byteLength === 0) return undefined;
    return textDecoder.decode(bytes);
  }

  return bytes.buffer;
}
