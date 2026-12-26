import { BadRequestError } from "../core/errors.ts";

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);

export async function parseRequestBody(request: Request): Promise<unknown> {
  if (BODYLESS_METHODS.has(request.method.toUpperCase()) || request.body === null) {
    return undefined;
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength === "0") {
    return undefined;
  }

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const mime = contentType.split(";")[0]?.trim() ?? "";

  if (mime === "application/json" || mime.endsWith("+json")) {
    const text = await request.text();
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
    const text = await request.text();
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
    return request.formData();
  }

  if (mime.startsWith("text/")) {
    return request.text();
  }

  // Fallback for unknown/binary content types
  if (mime === "") {
    const text = await request.text();
    return text.length === 0 ? undefined : text;
  }

  return request.arrayBuffer();
}
