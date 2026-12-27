import { createToken, type Token } from "../container/token.ts";

export interface WsRawSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface WsPreparedUpgrade {
  readonly connectionId: string;
  readonly maxPayloadBytes: number;
  onOpen(socket: WsRawSocket): void | Promise<void>;
  onMessage(data: string | Uint8Array): void | Promise<void>;
  onClose(code: number, reason: string): void | Promise<void>;
  onError(error: Error): void | Promise<void>;
}

export type WsUpgradeDecision =
  | { readonly kind: "upgrade"; readonly prepared: WsPreparedUpgrade }
  | { readonly kind: "reject"; readonly response: Response }
  | { readonly kind: "not_matched" };

/**
 * Runtime-agnostic WebSocket upgrade bridge discovered by `App` when
 * `modwire/ws` is imported and consumed by runtime server adapters
 * (`bun`, `node`, `deno`).
 */
export interface WebSocketBridge {
  prepareUpgrade(
    request: Request,
    info?: { readonly remoteAddress?: string },
  ): Promise<WsUpgradeDecision>;
  setGlobalPrefix?(prefix: string): void;
  closeAll(code?: number, reason?: string): void;
}

export const WEBSOCKET_BRIDGE_TOKEN: Token<WebSocketBridge> =
  createToken<WebSocketBridge>("MODWIRE_WS_BRIDGE");
