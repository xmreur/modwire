import { HttpError } from "../core/errors.ts";
import type { RouteInfo } from "../core/types.ts";

export interface LoggingOptions {
  readonly enabled?: boolean;
  readonly format?: "pretty" | "json";
  readonly includeStack?: boolean;
  readonly ignorePaths?: readonly string[];
  readonly sink?: (line: string) => void;
}

export interface RequestLogEntry {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
  readonly error?: unknown;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
} as const;

export function isDevMode(): boolean {
  return process.env.MODWIRE_DEV === "1";
}

function useColors(): boolean {
  return process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== "0";
}

function colorize(color: keyof typeof ANSI, text: string): string {
  return useColors() ? `${ANSI[color]}${text}${ANSI.reset}` : text;
}

function colorMethod(method: string): string {
  const padded = method.padEnd(7);
  switch (method) {
    case "GET":
      return colorize("cyan", padded);
    case "POST":
      return colorize("green", padded);
    case "PUT":
    case "PATCH":
      return colorize("yellow", padded);
    case "DELETE":
      return colorize("red", padded);
    default:
      return colorize("magenta", padded);
  }
}

function colorStatus(status: number): string {
  const str = String(status);
  if (status >= 500) return colorize("red", str);
  if (status >= 400) return colorize("yellow", str);
  if (status >= 300) return colorize("cyan", str);
  return colorize("green", str);
}

function colorDuration(ms: number): string {
  const text = `${ms.toFixed(2)}ms`;
  if (ms >= 500) return colorize("red", text);
  if (ms >= 100) return colorize("yellow", text);
  return colorize("dim", text);
}

function formatTime(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function extractErrorSummary(
  error: unknown,
): { code: string; message: string; stack?: string } | undefined {
  if (!error) return undefined;
  if (error instanceof HttpError) {
    return {
      code: error.code,
      message: error.message,
      stack: error.stack,
    };
  }
  if (error instanceof Error) {
    return {
      code: error.name || "ERROR",
      message: error.message,
      stack: error.stack,
    };
  }
  return { code: "ERROR", message: String(error) };
}

export function formatRequestLog(
  entry: RequestLogEntry,
  options: { format?: "pretty" | "json"; includeStack?: boolean } = {},
): string {
  const errSummary = extractErrorSummary(entry.error);

  if (options.format === "json") {
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      method: entry.method,
      path: entry.path,
      status: entry.status,
      durationMs: Number(entry.durationMs.toFixed(2)),
      ...(errSummary
        ? {
            error: {
              code: errSummary.code,
              message: errSummary.message,
            },
          }
        : {}),
    });
  }

  const time = colorize("dim", formatTime());
  const method = colorMethod(entry.method);
  const status = colorStatus(entry.status);
  const duration = colorDuration(entry.durationMs);
  const errPart = errSummary
    ? `  ${colorize(entry.status >= 500 ? "red" : "yellow", `${errSummary.code}: ${errSummary.message}`)}`
    : "";

  let line = `${time}  ${method} ${entry.path}  ${status}  ${duration}${errPart}`;

  if (
    options.includeStack &&
    entry.status >= 500 &&
    errSummary?.stack
  ) {
    const indented = errSummary.stack
      .split("\n")
      .slice(1)
      .map((l) => `  ${colorize("dim", l.trim())}`)
      .join("\n");
    if (indented) {
      line += `\n${indented}`;
    }
  }

  return line;
}

export function formatStartupBanner(options: {
  url: string;
  routes: readonly RouteInfo[];
  openApiPath?: string;
  docsPath?: string;
  bootMs: number;
}): string {
  const baseUrl = options.url.endsWith("/")
    ? options.url.slice(0, -1)
    : options.url;
  const lines: string[] = [];

  lines.push(
    `${colorize("bold", colorize("cyan", "Modwire"))} ${colorize("dim", `ready in ${options.bootMs.toFixed(0)}ms`)}`,
  );
  lines.push(`  ${colorize("dim", "Server:")}   ${colorize("green", baseUrl)}`);
  if (options.openApiPath) {
    lines.push(
      `  ${colorize("dim", "OpenAPI:")}  ${colorize("cyan", `${baseUrl}${options.openApiPath}`)}`,
    );
  }
  if (options.docsPath) {
    lines.push(
      `  ${colorize("dim", "Docs:")}     ${colorize("cyan", `${baseUrl}${options.docsPath}`)}`,
    );
  }

  if (options.routes.length > 0) {
    lines.push("");
    const maxPathLen = Math.min(
      42,
      Math.max(...options.routes.map((r) => r.path.length), 12),
    );
    for (const route of options.routes) {
      const m = colorMethod(route.method);
      const p = route.path.padEnd(maxPathLen + 2);
      const target = colorize("dim", `${route.controller}.${route.handler}`);
      lines.push(`  ${m} ${p} ${target}`);
    }
  }

  return lines.join("\n");
}
