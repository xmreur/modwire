import type { StandardSchemaV1 } from "../core/types.ts";

export interface WsGatewayOptions {
  /** WebSocket endpoint path (e.g. `"/ws/chat"` or `"/ws/rooms/:roomId"`). */
  readonly path?: string;
  /** Maximum incoming message payload size in bytes (default: `1_048_576` = 1 MiB). */
  readonly maxPayloadBytes?: number;
}

export interface WsUpgradeContext {
  readonly request: Request;
  readonly url: URL;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly params: Record<string, string>;
  readonly ip: string | undefined;
  /** Mutable bag carried over onto `client.data` after upgrade succeeds. */
  readonly data: Record<string, unknown>;
}

export interface WsBroadcastOptions {
  /** Optional client ID (or list of client IDs) to exclude from the broadcast. */
  readonly except?: string | readonly string[];
}

export interface WsEmitTarget {
  emit(event: string, data: unknown, options?: WsBroadcastOptions): void;
  send(
    payload: string | Uint8Array | Record<string, unknown>,
    options?: WsBroadcastOptions,
  ): void;
}

/**
 * Portable per-connection WebSocket client handle.
 */
export interface WsClient {
  readonly id: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly params: Record<string, string>;
  readonly ip: string | undefined;
  readonly data: Record<string, unknown>;
  readonly rooms: ReadonlySet<string>;
  readonly isOpen: boolean;

  /** Sends raw text, binary bytes, or a JSON-serialized object. */
  send(payload: string | Uint8Array | Record<string, unknown>): void;
  /** Sends a structured `{ event, data }` JSON message compatible with `@OnMessage(event)`. */
  emit(event: string, data: unknown): void;
  /** Adds this client to a named room (cleaned up automatically on disconnect). */
  join(room: string): void;
  /** Removes this client from a named room. */
  leave(room: string): void;
  /** Closes the WebSocket connection with an optional RFC 6455 close code & reason. */
  close(code?: number, reason?: string): void;
}

/**
 * Optional typed interface for WebSocket gateway classes.
 * Gateways may use `@OnConnect`/`@OnMessage`/`@OnDisconnect`/`@OnError` decorators,
 * implement these lifecycle methods directly, or combine both.
 */
export interface WsGatewayLifecycle {
  onUpgrade?(ctx: WsUpgradeContext): boolean | Response | Promise<boolean | Response>;
  onConnect?(client: WsClient): void | Promise<void>;
  onMessage?(
    client: WsClient,
    data: string | Uint8Array,
  ): void | Promise<void>;
  onDisconnect?(
    client: WsClient,
    code: number,
    reason: string,
  ): void | Promise<void>;
  onError?(client: WsClient, error: Error): void | Promise<void>;
}

export interface WsMessageHandlerMetadata {
  readonly methodName: string | symbol;
  readonly event?: string;
  readonly schema?: StandardSchemaV1;
}

export interface WsGatewayMetadata {
  readonly path: string;
  readonly maxPayloadBytes?: number;
  readonly connectHandlers: (string | symbol)[];
  readonly disconnectHandlers: (string | symbol)[];
  readonly errorHandlers: (string | symbol)[];
  readonly messageHandlers: WsMessageHandlerMetadata[];
}
