/** Default SSE heartbeat keep-alive interval in milliseconds (15 seconds). */
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

/** Default SSE heartbeat comment text. */
export const DEFAULT_SSE_HEARTBEAT_COMMENT = "keep-alive";

export interface SseEvent<T = unknown> {
  /**
   * Event payload. Strings are emitted verbatim (split across `data:` lines);
   * non-string values are JSON-serialized.
   */
  readonly data: T;
  /** Optional SSE event name (`event: <name>`). */
  readonly event?: string;
  /** Optional SSE event ID (`id: <id>`). */
  readonly id?: string;
  /** Optional client reconnection delay in milliseconds (`retry: <ms>`). */
  readonly retry?: number;
  /** Optional SSE comment line (`: <comment>`). */
  readonly comment?: string;
}

export interface SseOptions {
  /**
   * Heartbeat keep-alive interval in milliseconds.
   * Sends a periodic SSE comment (`: keep-alive\n\n`) to prevent idle proxy timeouts.
   * Pass `false` or `0` to disable heartbeats.
   * @default 15000
   */
  readonly heartbeatMs?: number | false;
  /** Comment text sent on each heartbeat tick (default: `"keep-alive"`). */
  readonly heartbeatComment?: string;
  /** Initial `retry: <ms>` directive sent immediately when the stream opens. */
  readonly retry?: number;
  /** Additional response headers merged onto the `text/event-stream` response. */
  readonly headers?: ConstructorParameters<typeof Headers>[0];
  /** HTTP status code (default: `200`). */
  readonly status?: number;
  /** Optional external `AbortSignal` linked to the stream lifecycle. */
  readonly signal?: AbortSignal;
}

export type SseCleanup = () => void | Promise<void>;

export interface SseStream<T = unknown> {
  /** Sends a typed SSE event frame. Returns `false` if the stream is already closed. */
  send(event: SseEvent<T>): boolean;
  /** Sends an SSE comment frame (`: <text>\n\n`). Returns `false` if already closed. */
  comment(text?: string): boolean;
  /** Gracefully closes the SSE stream and runs all cleanup callbacks. */
  close(): void;
  /** Unified `AbortSignal` that aborts on client disconnect, `close()`, or external abort. */
  readonly signal: AbortSignal;
  /** Whether the stream has been closed or aborted. */
  readonly closed: boolean;
  /** Value of the client's `Last-Event-ID` request header, if provided. */
  readonly lastEventId: string | undefined;
  /** Registers a cleanup callback invoked once when the stream closes or aborts. */
  onClose(cleanup: SseCleanup): void;
}

export type SseProducer<T = unknown> = (
  stream: SseStream<T>,
) => void | SseCleanup | Promise<void | SseCleanup>;

const textEncoder = new TextEncoder();

function sanitizeHeaderField(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

/**
 * Formats an SSE comment frame (`: <text>\n\n`).
 */
export function formatSseComment(
  text = DEFAULT_SSE_HEARTBEAT_COMMENT,
): string {
  const lines = text.split(/\r\n|\r|\n/);
  let out = "";
  for (const line of lines) {
    out += `: ${line}\n`;
  }
  return `${out}\n`;
}

/**
 * Formats a typed `SseEvent` into a WHATWG Server-Sent Events wire frame.
 */
export function formatSseEvent<T = unknown>(event: SseEvent<T>): string {
  let out = "";

  if (event.comment !== undefined) {
    for (const line of event.comment.split(/\r\n|\r|\n/)) {
      out += `: ${line}\n`;
    }
  }
  if (event.event !== undefined) {
    out += `event: ${sanitizeHeaderField(event.event)}\n`;
  }
  if (event.id !== undefined) {
    out += `id: ${sanitizeHeaderField(event.id)}\n`;
  }
  if (
    event.retry !== undefined &&
    Number.isFinite(event.retry) &&
    event.retry >= 0
  ) {
    out += `retry: ${Math.floor(event.retry)}\n`;
  }

  const rawData =
    typeof event.data === "string" ? event.data : JSON.stringify(event.data);
  const dataLines = (rawData ?? "").split(/\r\n|\r|\n/);
  for (const line of dataLines) {
    out += `data: ${line}\n`;
  }

  return `${out}\n`;
}

/**
 * Runtime type guard for `AsyncIterable`.
 */
export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Symbol.asyncIterator in value &&
    typeof (value as Record<PropertyKey, unknown>)[Symbol.asyncIterator] ===
      "function"
  );
}

/**
 * Runtime type guard for `SseEvent` objects.
 */
export function isSseEvent(value: unknown): value is SseEvent {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return "data" in value;
}

/**
 * Creates a portable Web Fetch `Response` streaming `text/event-stream` frames
 * with heartbeat keep-alive and abort-signal cleanup.
 */
export function createSseResponse<T = unknown>(
  source: SseProducer<T> | AsyncIterable<SseEvent<T> | T>,
  options: SseOptions & { readonly request?: Request } = {},
): Response {
  const headers = new Headers(options.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "text/event-stream; charset=utf-8");
  }
  if (!headers.has("cache-control")) {
    headers.set("cache-control", "no-cache, no-transform");
  }
  if (!headers.has("connection")) {
    headers.set("connection", "keep-alive");
  }
  if (!headers.has("x-accel-buffering")) {
    headers.set("x-accel-buffering", "no");
  }

  const status = options.status ?? 200;
  const heartbeatMs =
    options.heartbeatMs === undefined
      ? DEFAULT_SSE_HEARTBEAT_MS
      : options.heartbeatMs === false
        ? 0
        : options.heartbeatMs;
  const heartbeatComment =
    options.heartbeatComment ?? DEFAULT_SSE_HEARTBEAT_COMMENT;
  const lastEventId = options.request?.headers.get("last-event-id") ?? undefined;

  const abortController = new AbortController();
  const cleanupCallbacks: SseCleanup[] = [];
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let activeIterator: AsyncIterator<SseEvent<T> | T> | undefined;

  const reqSignal = options.request?.signal;
  const extSignal = options.signal;

  const enqueueText = (chunk: string): boolean => {
    if (closed || !streamController) return false;
    try {
      streamController.enqueue(textEncoder.encode(chunk));
      return true;
    } catch {
      teardown(false);
      return false;
    }
  };

  const onExternalAbort = (): void => {
    teardown(true);
  };

  const teardown = (closeController: boolean): void => {
    if (closed) return;
    closed = true;

    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }

    reqSignal?.removeEventListener("abort", onExternalAbort);
    extSignal?.removeEventListener("abort", onExternalAbort);

    if (!abortController.signal.aborted) {
      abortController.abort();
    }

    if (closeController && streamController) {
      try {
        streamController.close();
      } catch {
        // Stream may already be closed or errored
      }
    }

    if (activeIterator) {
      const iter = activeIterator;
      activeIterator = undefined;
      if (typeof iter.return === "function") {
        void Promise.resolve(iter.return()).catch(() => {});
      }
    }

    for (let i = cleanupCallbacks.length - 1; i >= 0; i--) {
      const fn = cleanupCallbacks[i];
      if (!fn) continue;
      try {
        void Promise.resolve(fn()).catch(() => {});
      } catch {
        // Ignore cleanup errors so remaining cleanups still run
      }
    }
    cleanupCallbacks.length = 0;
  };

  const streamHandle: SseStream<T> = {
    send(event: SseEvent<T>): boolean {
      return enqueueText(formatSseEvent(event));
    },
    comment(text?: string): boolean {
      return enqueueText(formatSseComment(text));
    },
    close(): void {
      teardown(true);
    },
    get signal(): AbortSignal {
      return abortController.signal;
    },
    get closed(): boolean {
      return closed;
    },
    lastEventId,
    onClose(cleanup: SseCleanup): void {
      if (closed) {
        try {
          void Promise.resolve(cleanup()).catch(() => {});
        } catch {
          // Ignore
        }
        return;
      }
      cleanupCallbacks.push(cleanup);
    },
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;

      // Handle already-aborted signals immediately
      if (reqSignal?.aborted || extSignal?.aborted) {
        teardown(true);
        return;
      }

      reqSignal?.addEventListener("abort", onExternalAbort, { once: true });
      extSignal?.addEventListener("abort", onExternalAbort, { once: true });

      if (
        options.retry !== undefined &&
        Number.isFinite(options.retry) &&
        options.retry >= 0
      ) {
        enqueueText(`retry: ${Math.floor(options.retry)}\n\n`);
      }

      if (heartbeatMs > 0 && Number.isFinite(heartbeatMs)) {
        const heartbeatFrame = formatSseComment(heartbeatComment);
        heartbeatTimer = setInterval(() => {
          enqueueText(heartbeatFrame);
        }, heartbeatMs);
        // Avoid pinning Node/Bun process exit on idle heartbeat timers
        const maybeTimer = heartbeatTimer as unknown as { unref?: () => void };
        maybeTimer.unref?.();
      }

      if (isAsyncIterable(source)) {
        activeIterator = source[Symbol.asyncIterator]();
      } else {
        void Promise.resolve()
          .then(() => source(streamHandle))
          .then(
            (maybeCleanup) => {
              if (typeof maybeCleanup === "function") {
                streamHandle.onClose(maybeCleanup);
              }
            },
            () => {
              teardown(true);
            },
          );
      }
    },
    async pull() {
      if (!activeIterator || closed) return;
      const iterator = activeIterator;
      try {
        const nextResult = await new Promise<
          IteratorResult<SseEvent<T> | T> | "aborted"
        >((resolve, reject) => {
          if (closed) {
            resolve("aborted");
            return;
          }
          const onAbort = () => resolve("aborted");
          abortController.signal.addEventListener("abort", onAbort, {
            once: true,
          });
          iterator.next().then(
            (res) => {
              abortController.signal.removeEventListener("abort", onAbort);
              resolve(res);
            },
            (err: unknown) => {
              abortController.signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });

        if (nextResult === "aborted" || closed) {
          teardown(true);
          return;
        }
        if (nextResult.done) {
          activeIterator = undefined;
          teardown(true);
          return;
        }

        const value = nextResult.value;
        const event: SseEvent<T> = isSseEvent(value)
          ? (value as SseEvent<T>)
          : { data: value as T };
        enqueueText(formatSseEvent(event));
      } catch {
        teardown(true);
      }
    },
    cancel() {
      teardown(false);
    },
  });

  return new Response(readable, { status, headers });
}
