import { ModwireError } from "../core/errors.ts";
import type { Constructor } from "../core/types.ts";
import type {
  WebSocketBridge,
  WsRawSocket,
  WsUpgradeDecision,
} from "../core/ws-bridge.ts";
import { normalizePath } from "../routing/path.ts";
import { validateWithSchema } from "../validation/validator.ts";
import { getWebSocketGatewayMetadata } from "./decorators.ts";
import type {
  WsGatewayLifecycle,
  WsGatewayMetadata,
  WsMessageHandlerMetadata,
  WsUpgradeContext,
} from "./types.ts";
import { ManagedWsClient, WsServer } from "./ws.server.ts";

const DEFAULT_MAX_PAYLOAD_BYTES = 1_048_576; // 1 MiB

interface CompiledGateway {
  readonly rawPath: string;
  segments: string[];
  readonly maxPayloadBytes: number;
  readonly instance: WsGatewayLifecycle & Record<string | symbol, unknown>;
  readonly metadata: WsGatewayMetadata;
  readonly eventHandlers: Map<string, WsMessageHandlerMetadata[]>;
  readonly rawHandlers: WsMessageHandlerMetadata[];
}

function splitSegments(p: string): string[] {
  const norm = normalizePath(p);
  return norm === "/" ? [] : norm.slice(1).split("/");
}

function matchSegments(
  pattern: readonly string[],
  actual: readonly string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const seg = pattern[i]!;
    if (seg.startsWith("*")) {
      const key = seg.slice(1) || "path";
      params[key] = actual.slice(i).map(decodeURIComponent).join("/");
      return params;
    }
    if (i >= actual.length) return null;
    const val = actual[i]!;
    if (seg.startsWith(":")) {
      params[seg.slice(1)] = decodeURIComponent(val);
    } else if (seg !== val) {
      return null;
    }
  }
  return pattern.length === actual.length ? params : null;
}

export interface WsHubOptions {
  readonly maxPayloadBytes?: number;
  readonly useGlobalPrefix?: boolean;
}

/**
 * Runtime-agnostic WebSocket upgrade & dispatch hub implementing `WebSocketBridge`.
 */
export class WsHub implements WebSocketBridge {
  private readonly server: WsServer;
  private readonly defaultMaxPayloadBytes: number;
  private readonly useGlobalPrefix: boolean;
  private readonly gateways: CompiledGateway[] = [];
  private globalPrefix = "";
  private seq = 0;

  constructor(server: WsServer, options: WsHubOptions = {}) {
    this.server = server;
    this.defaultMaxPayloadBytes =
      options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.useGlobalPrefix = options.useGlobalPrefix ?? false;
  }

  setGlobalPrefix(prefix: string): void {
    this.globalPrefix = prefix;
    if (!this.useGlobalPrefix) return;
    for (const gw of this.gateways) {
      gw.segments = splitSegments(normalizePath(this.globalPrefix, gw.rawPath));
    }
  }

  registerGateway(
    ctor: Constructor,
    instance: WsGatewayLifecycle & Record<string | symbol, unknown>,
  ): void {
    const metadata = getWebSocketGatewayMetadata(ctor);
    if (!metadata) {
      throw new ModwireError(
        "WS_GATEWAY_NOT_DECORATED",
        `Class "${ctor.name}" is not decorated with @WebSocketGateway().`,
      );
    }

    const eventHandlers = new Map<string, WsMessageHandlerMetadata[]>();
    const rawHandlers: WsMessageHandlerMetadata[] = [];

    for (const h of metadata.messageHandlers) {
      if (h.event !== undefined) {
        const list = eventHandlers.get(h.event) ?? [];
        list.push(h);
        eventHandlers.set(h.event, list);
      } else {
        rawHandlers.push(h);
      }
    }

    const fullPath = this.useGlobalPrefix
      ? normalizePath(this.globalPrefix, metadata.path)
      : normalizePath(metadata.path);

    this.gateways.push({
      rawPath: metadata.path,
      segments: splitSegments(fullPath),
      maxPayloadBytes:
        metadata.maxPayloadBytes ?? this.defaultMaxPayloadBytes,
      instance,
      metadata,
      eventHandlers,
      rawHandlers,
    });
  }

  async prepareUpgrade(
    request: Request,
    info?: { readonly remoteAddress?: string },
  ): Promise<WsUpgradeDecision> {
    const url = new URL(request.url);
    const actualSegments = splitSegments(url.pathname);

    let matched: { gateway: CompiledGateway; params: Record<string, string> } | undefined;
    for (const gateway of this.gateways) {
      try {
        const params = matchSegments(gateway.segments, actualSegments);
        if (params !== null) {
          matched = { gateway, params };
          break;
        }
      } catch {
        return {
          kind: "reject",
          response: new Response(
            JSON.stringify({
              status: 400,
              code: "BAD_REQUEST",
              message: "Malformed URL encoding in WebSocket path",
              details: null,
            }),
            {
              status: 400,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          ),
        };
      }
    }

    if (!matched) {
      return { kind: "not_matched" };
    }

    const { gateway, params } = matched;
    const upgradeCtx: WsUpgradeContext = {
      request,
      url,
      headers: request.headers,
      query: url.searchParams,
      params,
      ip: info?.remoteAddress,
      data: {},
    };

    if (typeof gateway.instance.onUpgrade === "function") {
      try {
        const decision = await gateway.instance.onUpgrade(upgradeCtx);
        if (decision instanceof Response) {
          return { kind: "reject", response: decision };
        }
        if (decision === false) {
          return {
            kind: "reject",
            response: new Response(
              JSON.stringify({
                status: 401,
                code: "UNAUTHORIZED",
                message: "WebSocket upgrade rejected",
                details: null,
              }),
              {
                status: 401,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            ),
          };
        }
      } catch (err) {
        const status =
          typeof (err as { status?: unknown })?.status === "number"
            ? (err as { status: number }).status
            : 403;
        const message =
          err instanceof Error ? err.message : "WebSocket upgrade rejected";
        return {
          kind: "reject",
          response: new Response(
            JSON.stringify({
              status,
              code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
              message,
              details: null,
            }),
            {
              status,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          ),
        };
      }
    }

    const connectionId = `ws_${++this.seq}`;
    let client: ManagedWsClient | undefined;

    const handleError = async (err: unknown): Promise<void> => {
      if (!client) return;
      const error = err instanceof Error ? err : new Error(String(err));
      for (const methodName of gateway.metadata.errorHandlers) {
        const fn = gateway.instance[methodName];
        if (typeof fn === "function") {
          await (fn as (c: ManagedWsClient, e: Error) => unknown).call(
            gateway.instance,
            client,
            error,
          );
        }
      }
      if (typeof gateway.instance.onError === "function") {
        await gateway.instance.onError(client, error);
      }
    };

    return {
      kind: "upgrade",
      prepared: {
        connectionId,
        maxPayloadBytes: gateway.maxPayloadBytes,
        onOpen: async (socket: WsRawSocket) => {
          client = new ManagedWsClient({
            id: connectionId,
            url,
            headers: request.headers,
            params,
            ip: info?.remoteAddress,
            data: upgradeCtx.data,
            server: this.server,
            socket,
          });
          this.server._registerClient(client);

          try {
            for (const methodName of gateway.metadata.connectHandlers) {
              const fn = gateway.instance[methodName];
              if (typeof fn === "function") {
                await (fn as (c: ManagedWsClient) => unknown).call(
                  gateway.instance,
                  client,
                );
              }
            }
            if (typeof gateway.instance.onConnect === "function") {
              await gateway.instance.onConnect(client);
            }
          } catch (err) {
            await handleError(err);
          }
        },
        onMessage: async (raw: string | Uint8Array) => {
          if (!client) return;
          try {
            const byteLen =
              typeof raw === "string"
                ? new TextEncoder().encode(raw).byteLength
                : raw.byteLength;
            if (byteLen > gateway.maxPayloadBytes) {
              client.close(1009, "Message too big");
              return;
            }

            let handled = false;
            if (typeof raw === "string" && gateway.eventHandlers.size > 0) {
              try {
                const parsed = JSON.parse(raw) as {
                  event?: unknown;
                  data?: unknown;
                };
                if (
                  parsed &&
                  typeof parsed === "object" &&
                  typeof parsed.event === "string"
                ) {
                  const handlers = gateway.eventHandlers.get(parsed.event);
                  if (handlers && handlers.length > 0) {
                    handled = true;
                    for (const h of handlers) {
                      const payload = h.schema
                        ? await validateWithSchema(
                            h.schema,
                            parsed.data,
                            `ws event "${parsed.event}"`,
                          )
                        : parsed.data;
                      const fn = gateway.instance[h.methodName];
                      if (typeof fn === "function") {
                        await (
                          fn as (c: ManagedWsClient, d: unknown) => unknown
                        ).call(gateway.instance, client, payload);
                      }
                    }
                  }
                }
              } catch (parseErr) {
                // If JSON.parse failed, fall through to raw handlers; rethrow validation/handler errors
                if (handled) throw parseErr;
              }
            }

            if (!handled) {
              for (const h of gateway.rawHandlers) {
                const payload = h.schema
                  ? await validateWithSchema(h.schema, raw, "ws message")
                  : raw;
                const fn = gateway.instance[h.methodName];
                if (typeof fn === "function") {
                  await (
                    fn as (c: ManagedWsClient, d: unknown) => unknown
                  ).call(gateway.instance, client, payload);
                }
              }
              if (typeof gateway.instance.onMessage === "function") {
                await gateway.instance.onMessage(client, raw);
              }
            }
          } catch (err) {
            await handleError(err);
          }
        },
        onClose: async (code: number, reason: string) => {
          if (!client) return;
          const closingClient = client;
          try {
            for (const methodName of gateway.metadata.disconnectHandlers) {
              const fn = gateway.instance[methodName];
              if (typeof fn === "function") {
                await (
                  fn as (c: ManagedWsClient, code: number, reason: string) => unknown
                ).call(gateway.instance, closingClient, code, reason);
              }
            }
            if (typeof gateway.instance.onDisconnect === "function") {
              await gateway.instance.onDisconnect(closingClient, code, reason);
            }
          } catch (err) {
            await handleError(err);
          } finally {
            this.server._unregisterClient(closingClient);
          }
        },
        onError: async (error: Error) => {
          await handleError(error);
        },
      },
    };
  }

  closeAll(code = 1001, reason = "Server shutting down"): void {
    this.server.disconnectAll(code, reason);
  }
}
