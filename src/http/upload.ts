import {
  BadRequestError,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
} from "../core/errors.ts";
import type { ParamMetadata } from "../core/metadata.ts";

/** Default multipart field name when `@UploadedFile()` is called without a field name. */
export const DEFAULT_UPLOAD_FIELD = "file";

/**
 * Extra multipart framing & companion form-field headroom added when computing
 * an automatic per-route `maxBodyBytes` ceiling from `@UploadedFile` / `@UploadedFiles`.
 */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export interface UploadedFileOptions {
  /** Multipart form field name (defaults to `"file"`). */
  readonly field?: string;
  /**
   * Maximum allowed file size in bytes.
   * Throws `413 PayloadTooLargeError` (`FILE_TOO_LARGE`) if exceeded.
   */
  readonly maxSize?: number;
  /**
   * Allowed MIME types, supporting exact types (`"image/png"`) and wildcards (`"image/*"`, `"* / *"`).
   * Throws `415 UnsupportedMediaTypeError` (`INVALID_FILE_TYPE`) if not matched.
   */
  readonly allowedMimeTypes?: readonly string[];
  /**
   * Whether the file is required (default: `true`).
   * When `false`, returns `undefined` if the field is missing or empty.
   */
  readonly required?: boolean;
}

export interface UploadedFilesOptions {
  /**
   * Multipart form field name.
   * When omitted, collects uploaded files across all multipart fields.
   */
  readonly field?: string;
  /** Maximum allowed size in bytes per individual file. */
  readonly maxSize?: number;
  /** Maximum combined size in bytes across all matched files. */
  readonly maxTotalSize?: number;
  /**
   * Maximum number of files allowed.
   * Throws `400 BadRequestError` (`TOO_MANY_FILES`) if exceeded.
   */
  readonly maxCount?: number;
  /**
   * Minimum number of files required.
   * Defaults to `1` when `required` is `true` (or omitted), and `0` when `required` is `false`.
   */
  readonly minCount?: number;
  /**
   * Allowed MIME types, supporting exact types (`"image/png"`) and wildcards (`"image/*"`, `"* / *"`).
   */
  readonly allowedMimeTypes?: readonly string[];
  /**
   * Whether at least one file is required (default: `true` unless `minCount === 0`).
   * When `false`, returns `[]` if no files are present.
   */
  readonly required?: boolean;
}

/**
 * Returns `true` when the `Content-Type` header specifies `multipart/form-data`.
 */
export function isMultipartContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "multipart/form-data";
}

/**
 * Checks whether a file's MIME type matches at least one allowed pattern.
 * Supports exact matches (`image/png`), type wildcards (`image/*`), and match-all wildcards.
 */
export function matchesMimeType(
  actualMime: string,
  allowed: readonly string[],
): boolean {
  if (allowed.length === 0) return true;
  const normalized = actualMime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!normalized) return false;

  const slashIdx = normalized.indexOf("/");
  const actualType = slashIdx >= 0 ? normalized.slice(0, slashIdx) : normalized;

  for (const pattern of allowed) {
    const p = pattern.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!p) continue;
    if (p === "*/*" || p === "*") return true;
    if (p === normalized) return true;
    if (p.endsWith("/*")) {
      const prefix = p.slice(0, -2);
      if (actualType === prefix) return true;
    }
  }
  return false;
}

function isNonEmptyFile(value: unknown): value is File {
  if (!(value instanceof File)) return false;
  // Browsers submit empty `<input type="file">` as an unnamed 0-byte File.
  // Preserve legitimate 0-byte named files (e.g. `empty.txt`).
  if (!value.name && value.size === 0) return false;
  return true;
}

/**
 * Validates an individual `File` against size and MIME type constraints.
 */
export function validateUploadedFile(
  file: File,
  field: string,
  options: {
    readonly maxSize?: number;
    readonly allowedMimeTypes?: readonly string[];
  },
): void {
  if (
    options.maxSize !== undefined &&
    Number.isFinite(options.maxSize) &&
    options.maxSize >= 0 &&
    file.size > options.maxSize
  ) {
    throw new PayloadTooLargeError(
      `Uploaded file "${file.name || field}" exceeds maximum allowed size of ${options.maxSize} bytes`,
      {
        field,
        filename: file.name,
        size: file.size,
        maxSize: options.maxSize,
      },
      "FILE_TOO_LARGE",
    );
  }

  if (
    options.allowedMimeTypes &&
    options.allowedMimeTypes.length > 0 &&
    !matchesMimeType(file.type, options.allowedMimeTypes)
  ) {
    throw new UnsupportedMediaTypeError(
      `Uploaded file "${file.name || field}" has disallowed MIME type "${file.type || "unknown"}"`,
      {
        field,
        filename: file.name,
        mimeType: file.type,
        allowedMimeTypes: [...options.allowedMimeTypes],
      },
      "INVALID_FILE_TYPE",
    );
  }
}

/**
 * Extracts and validates a single uploaded `File` from `FormData`.
 */
export function extractUploadedFile(
  formData: FormData | undefined,
  options: UploadedFileOptions = {},
): File | undefined {
  const field = options.field ?? DEFAULT_UPLOAD_FIELD;
  const required = options.required ?? true;

  let file: File | undefined;
  if (formData) {
    const entries = formData.getAll(field);
    for (const entry of entries) {
      if (isNonEmptyFile(entry)) {
        file = entry;
        break;
      }
    }
  }

  if (!file) {
    if (required) {
      throw new BadRequestError(
        `Missing required uploaded file in field "${field}"`,
        { field },
        "MISSING_FILE",
      );
    }
    return undefined;
  }

  validateUploadedFile(file, field, options);
  return file;
}

/**
 * Extracts and validates multiple uploaded `File` instances from `FormData`.
 */
export function extractUploadedFiles(
  formData: FormData | undefined,
  options: UploadedFilesOptions = {},
): File[] {
  const field = options.field;
  const fieldLabel = field ?? "*";
  const required =
    options.required ?? (options.minCount !== undefined ? options.minCount > 0 : true);
  const minCount = options.minCount ?? (required ? 1 : 0);

  const files: Array<{ field: string; file: File }> = [];
  if (formData) {
    if (field !== undefined) {
      for (const entry of formData.getAll(field)) {
        if (isNonEmptyFile(entry)) {
          files.push({ field, file: entry });
        }
      }
    } else {
      for (const [entryField, entry] of formData.entries()) {
        if (isNonEmptyFile(entry)) {
          files.push({ field: entryField, file: entry });
        }
      }
    }
  }

  if (files.length === 0 && required && minCount <= 1) {
    throw new BadRequestError(
      field
        ? `Missing required uploaded file(s) in field "${field}"`
        : "Missing required uploaded file(s)",
      { field: fieldLabel },
      "MISSING_FILE",
    );
  }

  if (files.length < minCount) {
    throw new BadRequestError(
      `Expected at least ${minCount} uploaded file(s)${field ? ` in field "${field}"` : ""}, received ${files.length}`,
      { field: fieldLabel, count: files.length, minCount },
      "TOO_FEW_FILES",
    );
  }

  if (options.maxCount !== undefined && files.length > options.maxCount) {
    throw new BadRequestError(
      `Too many uploaded files${field ? ` in field "${field}"` : ""}: maximum is ${options.maxCount}, received ${files.length}`,
      { field: fieldLabel, count: files.length, maxCount: options.maxCount },
      "TOO_MANY_FILES",
    );
  }

  let totalSize = 0;
  const result: File[] = [];
  for (const item of files) {
    validateUploadedFile(item.file, item.field, options);
    totalSize += item.file.size;
    result.push(item.file);
  }

  if (
    options.maxTotalSize !== undefined &&
    Number.isFinite(options.maxTotalSize) &&
    options.maxTotalSize >= 0 &&
    totalSize > options.maxTotalSize
  ) {
    throw new PayloadTooLargeError(
      `Combined uploaded file size (${totalSize} bytes) exceeds maximum allowed total of ${options.maxTotalSize} bytes`,
      {
        field: fieldLabel,
        totalSize,
        maxTotalSize: options.maxTotalSize,
      },
      "FILES_TOO_LARGE",
    );
  }

  return result;
}

/**
 * Extracts non-file text fields from `FormData` into a plain object.
 * Single values become `string`; repeated keys become `string[]`.
 */
export function extractMultipartFields(
  formData: FormData,
): Record<string, string | string[]> {
  const record: Record<string, string | string[]> = {};
  for (const [key, value] of formData.entries()) {
    if (typeof value !== "string") continue;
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

/**
 * Computes an automatic multipart `maxBodyBytes` ceiling when upload parameter
 * decorators declare `maxSize` or `maxTotalSize` without an explicit `@BodyLimit()`.
 */
export function computeUploadBodyLimit(
  params: readonly ParamMetadata[],
): number | undefined {
  let totalUploadBytes = 0;
  let hasUploadLimit = false;

  for (const param of params) {
    if (param.kind === "uploadedFile") {
      const opts = param.uploadOptions as UploadedFileOptions | undefined;
      if (opts?.maxSize !== undefined) {
        if (!Number.isFinite(opts.maxSize)) return Infinity;
        if (opts.maxSize >= 0) {
          totalUploadBytes += opts.maxSize;
          hasUploadLimit = true;
        }
      }
    } else if (param.kind === "uploadedFiles") {
      const opts = param.uploadOptions as UploadedFilesOptions | undefined;
      if (opts?.maxTotalSize !== undefined) {
        if (!Number.isFinite(opts.maxTotalSize)) return Infinity;
        if (opts.maxTotalSize >= 0) {
          totalUploadBytes += opts.maxTotalSize;
          hasUploadLimit = true;
        }
      } else if (opts?.maxSize !== undefined) {
        if (!Number.isFinite(opts.maxSize)) return Infinity;
        if (opts.maxSize >= 0) {
          const multiplier =
            opts.maxCount !== undefined && Number.isFinite(opts.maxCount)
              ? Math.max(1, opts.maxCount)
              : 1;
          totalUploadBytes += opts.maxSize * multiplier;
          hasUploadLimit = true;
        }
      }
    }
  }

  return hasUploadLimit
    ? totalUploadBytes + MULTIPART_OVERHEAD_BYTES
    : undefined;
}
