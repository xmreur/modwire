import { Injectable } from "../container/provider.ts";
import { createToken } from "../container/token.ts";
import type { Middleware } from "../middleware/middleware.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const LOGGER_TOKEN = createToken<Logger>("MODWIRE_LOGGER");

export interface ConsoleLoggerOptions {
  readonly level?: LogLevel;
  readonly format?: "json" | "pretty";
  readonly sink?: (line: string, level: LogLevel) => void;
}

@Injectable()
export class ConsoleLogger implements Logger {
  private readonly minPriority: number;
  private readonly format: "json" | "pretty";
  private readonly sink: (line: string, level: LogLevel) => void;

  constructor(options: ConsoleLoggerOptions = {}) {
    this.minPriority = LOG_LEVEL_PRIORITY[options.level ?? "info"];
    this.format = options.format ?? "pretty";
    this.sink =
      options.sink ??
      ((line, level) => {
        if (level === "error") console.error(line);
        else if (level === "warn") console.warn(line);
        else console.log(line);
      });
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.write("debug", message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write("info", message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write("warn", message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write("error", message, meta);
  }

  private write(
    level: LogLevel,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    if (LOG_LEVEL_PRIORITY[level] < this.minPriority) return;

    const timestamp = new Date().toISOString();
    if (this.format === "json") {
      this.sink(
        JSON.stringify({ timestamp, level, message, ...(meta ?? {}) }),
        level,
      );
      return;
    }

    const metaSuffix =
      meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    this.sink(
      `${timestamp} [${level.toUpperCase()}] ${message}${metaSuffix}`,
      level,
    );
  }
}

export function requestLoggerMiddleware(
  logger: Logger = new ConsoleLogger(),
): Middleware {
  return async (ctx, next) => {
    const start = performance.now();
    const response = await next();
    const durationMs = Number((performance.now() - start).toFixed(2));
    logger.info(`${ctx.method} ${ctx.url.pathname}`, {
      method: ctx.method,
      path: ctx.url.pathname,
      status: response.status,
      durationMs,
    });
    return response;
  };
}
