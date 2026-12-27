import { Injectable } from "../container/provider.ts";
import type { Constructor, StandardSchemaV1 } from "../core/types.ts";
import type {
  WsGatewayMetadata,
  WsGatewayOptions,
  WsMessageHandlerMetadata,
} from "./types.ts";

const gatewayStore = new WeakMap<Constructor, WsGatewayMetadata>();

function ensureGatewayMetadata(target: Constructor): WsGatewayMetadata {
  let meta = gatewayStore.get(target);
  if (!meta) {
    meta = {
      path: "/ws",
      connectHandlers: [],
      disconnectHandlers: [],
      errorHandlers: [],
      messageHandlers: [],
    };
    gatewayStore.set(target, meta);
  }
  return meta;
}

export function getWebSocketGatewayMetadata(
  target: Constructor,
): WsGatewayMetadata | undefined {
  return gatewayStore.get(target);
}

/**
 * Marks a class as a Modwire WebSocket gateway listening on `path` (default `"/ws"`).
 * Automatically registers constructor DI metadata (no extra `@Injectable()` needed).
 */
export function WebSocketGateway(
  pathOrOptions?: string | WsGatewayOptions,
): ClassDecorator {
  const opts: WsGatewayOptions =
    typeof pathOrOptions === "string"
      ? { path: pathOrOptions }
      : (pathOrOptions ?? {});

  return (target) => {
    const ctor = target as unknown as Constructor;
    // Register constructor DI metadata just like @Injectable()
    Injectable()(target);
    const existing = ensureGatewayMetadata(ctor);
    gatewayStore.set(ctor, {
      ...existing,
      path: opts.path ?? existing.path,
      maxPayloadBytes: opts.maxPayloadBytes ?? existing.maxPayloadBytes,
    });
  };
}

/**
 * Marks a gateway method to run whenever a WebSocket client connects.
 */
export function OnConnect(): MethodDecorator {
  return (target, propertyKey) => {
    const meta = ensureGatewayMetadata(target.constructor as Constructor);
    meta.connectHandlers.push(propertyKey);
  };
}

/**
 * Marks a gateway method to run whenever a WebSocket client disconnects.
 */
export function OnDisconnect(): MethodDecorator {
  return (target, propertyKey) => {
    const meta = ensureGatewayMetadata(target.constructor as Constructor);
    meta.disconnectHandlers.push(propertyKey);
  };
}

/**
 * Marks a gateway method to handle incoming WebSocket messages.
 *
 * - `@OnMessage("chat:send")` handles JSON `{ event: "chat:send", data }` envelopes
 *   and passes `data` as the second argument (optionally validated by a Standard Schema v1 validator).
 * - `@OnMessage()` (without an event name) handles raw text/binary messages or unmatched events.
 */
export function OnMessage(
  event?: string,
  schema?: StandardSchemaV1,
): MethodDecorator {
  return (target, propertyKey) => {
    const meta = ensureGatewayMetadata(target.constructor as Constructor);
    const entry: WsMessageHandlerMetadata = {
      methodName: propertyKey,
      event,
      schema,
    };
    meta.messageHandlers.push(entry);
  };
}

/**
 * Marks a gateway method to handle errors thrown by message/lifecycle handlers or socket transport.
 */
export function OnError(): MethodDecorator {
  return (target, propertyKey) => {
    const meta = ensureGatewayMetadata(target.constructor as Constructor);
    meta.errorHandlers.push(propertyKey);
  };
}
