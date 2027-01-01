import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { App } from "../../core/application.ts";
import type { ListenOptions, ServerHandle } from "../../core/types.ts";
import { formatStartupBanner, isDevMode } from "../../logging/dev-logger.ts";
import { acceptNodeWebSocket, writeHttpRejection } from "./ws-codec.ts";

export type NodeServeOptions = ListenOptions;

function toFetchRequest(
  req: IncomingMessage,
  baseOrigin: string,
  signal?: AbortSignal,
): Request {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", baseOrigin);
  const headers = new Headers();

  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }

  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody
    ? (Readable.toWeb(req) as unknown as ConstructorParameters<typeof Request>[1] extends { body?: infer B } ? B : never)
    : undefined;

  return new Request(url.toString(), {
    method,
    headers,
    ...(signal ? { signal } : {}),
    ...(body ? { body, duplex: "half" } : {}),
  } as RequestInit);
}

async function writeFetchResponse(
  fetchRes: Response,
  res: ServerResponse,
): Promise<void> {
  res.statusCode = fetchRes.status;
  res.statusMessage = fetchRes.statusText;

  fetchRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") {
      const existing = res.getHeader("set-cookie");
      if (Array.isArray(existing)) {
        res.setHeader("set-cookie", [...existing, value]);
      } else if (typeof existing === "string") {
        res.setHeader("set-cookie", [existing, value]);
      } else {
        res.setHeader("set-cookie", [value]);
      }
    } else {
      res.setHeader(key, value);
    }
  });

  if (!fetchRes.body) {
    res.end();
    return;
  }

  res.flushHeaders();

  const reader = fetchRes.body.getReader();
  const onClose = () => {
    if (!res.writableEnded) {
      void reader.cancel().catch(() => {});
    }
  };
  res.once("close", onClose);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded) break;
      if (value) {
        res.write(value);
      }
    }
  } finally {
    res.off("close", onClose);
    reader.releaseLock();
    if (!res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Starts a Node.js `node:http` server backed by a portable Modwire `App`.
 */
export async function serve(
  app: App,
  options: NodeServeOptions = {},
): Promise<ServerHandle> {
  const bootStart = performance.now();
  await app.init();

  const hostname = options.hostname ?? "127.0.0.1";
  const requestedPort = options.port ?? 3000;

  let origin = `http://${hostname}:${requestedPort}`;
  const server = createServer((req, res) => {
    void (async () => {
      const abortController = new AbortController();
      const onAbort = () => {
        if (!res.writableEnded && !abortController.signal.aborted) {
          abortController.abort();
        }
      };
      req.once("aborted", onAbort);
      res.once("close", onAbort);

      try {
        const fetchReq = toFetchRequest(req, origin, abortController.signal);
        const fetchRes = await app.fetch(fetchReq, {
          remoteAddress: req.socket.remoteAddress,
        });
        await writeFetchResponse(fetchRes, res);
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(
            JSON.stringify({
              status: 500,
              code: "INTERNAL_SERVER_ERROR",
              message: "Internal server error",
              details: null,
            }),
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      } finally {
        req.off("aborted", onAbort);
        res.off("close", onAbort);
      }
    })();
  });

  const wsBridge = app.getWebSocketBridge();
  if (wsBridge) {
    server.on("upgrade", (req, socket, head) => {
      void (async () => {
        try {
          const fetchReq = toFetchRequest(req, origin);
          const decision = await wsBridge.prepareUpgrade(fetchReq, {
            remoteAddress: req.socket.remoteAddress,
          });
          if (decision.kind === "upgrade") {
            acceptNodeWebSocket(req, socket, head, decision.prepared);
          } else if (decision.kind === "reject") {
            writeHttpRejection(socket, decision.response);
          } else {
            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            socket.destroy();
          }
        } catch {
          socket.write(
            "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n",
          );
          socket.destroy();
        }
      })();
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  const actualPort = addr?.port ?? requestedPort;
  origin = `http://${hostname}:${actualPort}`;
  const url = `${origin}/`;

  const showBanner =
    options.banner !== undefined
      ? options.banner
      : isDevMode() || app.isLoggingEnabled();
  if (showBanner) {
    console.log(
      formatStartupBanner({
        url,
        routes: app.getRoutes(),
        openApiPath: app.getOpenApiPath(),
        docsPath: app.getDocsPath(),
        bootMs: performance.now() - bootStart,
      }),
    );
  }

  let stopped = false;
  let signalHandler: (() => void) | undefined;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (signalHandler) {
      process.off("SIGINT", signalHandler);
      process.off("SIGTERM", signalHandler);
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await app.close();
  };

  if (options.gracefulShutdown !== false) {
    signalHandler = () => {
      void stop();
    };
    process.on("SIGINT", signalHandler);
    process.on("SIGTERM", signalHandler);
  }

  return {
    url,
    port: actualPort,
    hostname,
    stop,
  };
}
