import { Injectable } from "../container/provider.ts";
import type { WsRawSocket } from "../core/ws-bridge.ts";
import type { WsBroadcastOptions, WsClient, WsEmitTarget } from "./types.ts";

function encodePayload(
  payload: string | Uint8Array | Record<string, unknown>,
): string | Uint8Array {
  if (typeof payload === "string" || payload instanceof Uint8Array) {
    return payload;
  }
  return JSON.stringify(payload);
}

function toExcludeSet(
  except: string | readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (!except) return undefined;
  return new Set(typeof except === "string" ? [except] : except);
}

export class ManagedWsClient implements WsClient {
  readonly id: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly query: URLSearchParams;
  readonly params: Record<string, string>;
  readonly ip: string | undefined;
  readonly data: Record<string, unknown>;

  private readonly _rooms = new Set<string>();
  private readonly server: WsServer;
  private readonly socket: WsRawSocket;
  private _open = true;

  constructor(options: {
    id: string;
    url: URL;
    headers: Headers;
    params: Record<string, string>;
    ip: string | undefined;
    data: Record<string, unknown>;
    server: WsServer;
    socket: WsRawSocket;
  }) {
    this.id = options.id;
    this.url = options.url;
    this.headers = options.headers;
    this.query = options.url.searchParams;
    this.params = options.params;
    this.ip = options.ip;
    this.data = options.data;
    this.server = options.server;
    this.socket = options.socket;
  }

  get rooms(): ReadonlySet<string> {
    return this._rooms;
  }

  get isOpen(): boolean {
    return this._open;
  }

  send(payload: string | Uint8Array | Record<string, unknown>): void {
    if (!this._open) return;
    this.socket.send(encodePayload(payload));
  }

  emit(event: string, data: unknown): void {
    this.send(JSON.stringify({ event, data }));
  }

  join(room: string): void {
    if (!this._open) return;
    this._rooms.add(room);
    this.server._addClientToRoom(this, room);
  }

  leave(room: string): void {
    if (this._rooms.delete(room)) {
      this.server._removeClientFromRoom(this, room);
    }
  }

  close(code?: number, reason?: string): void {
    if (!this._open) return;
    this._open = false;
    this.socket.close(code, reason);
  }

  /** @internal */
  _markClosed(): void {
    this._open = false;
    for (const room of this._rooms) {
      this.server._removeClientFromRoom(this, room);
    }
    this._rooms.clear();
  }
}

/**
 * Injectable WebSocket server manager providing room management and broadcasting
 * across all connected clients.
 */
@Injectable()
export class WsServer {
  private readonly clients = new Map<string, ManagedWsClient>();
  private readonly rooms = new Map<string, Set<ManagedWsClient>>();

  /** @internal */
  _registerClient(client: ManagedWsClient): void {
    this.clients.set(client.id, client);
  }

  /** @internal */
  _unregisterClient(client: ManagedWsClient): void {
    client._markClosed();
    this.clients.delete(client.id);
  }

  /** @internal */
  _addClientToRoom(client: ManagedWsClient, room: string): void {
    let set = this.rooms.get(room);
    if (!set) {
      set = new Set();
      this.rooms.set(room, set);
    }
    set.add(client);
  }

  /** @internal */
  _removeClientFromRoom(client: ManagedWsClient, room: string): void {
    const set = this.rooms.get(room);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) {
      this.rooms.delete(room);
    }
  }

  getClient(id: string): WsClient | undefined {
    return this.clients.get(id);
  }

  getClients(room?: string): readonly WsClient[] {
    if (room !== undefined) {
      const members = this.rooms.get(room);
      return members ? [...members] : [];
    }
    return [...this.clients.values()];
  }

  /**
   * Returns an emit/send target scoped to all clients currently joined to `room`.
   */
  to(room: string): WsEmitTarget {
    return {
      emit: (event, data, options) => {
        const frame = JSON.stringify({ event, data });
        this.deliverToSet(this.rooms.get(room), frame, options);
      },
      send: (payload, options) => {
        const encoded = encodePayload(payload);
        this.deliverToSet(this.rooms.get(room), encoded, options);
      },
    };
  }

  /**
   * Broadcasts a structured `{ event, data }` message to all connected clients.
   */
  broadcast(
    event: string,
    data: unknown,
    options?: WsBroadcastOptions,
  ): void {
    const frame = JSON.stringify({ event, data });
    this.deliverToSet(this.clients.values(), frame, options);
  }

  /**
   * Broadcasts raw text, binary bytes, or a JSON object to all connected clients.
   */
  broadcastRaw(
    payload: string | Uint8Array | Record<string, unknown>,
    options?: WsBroadcastOptions,
  ): void {
    const encoded = encodePayload(payload);
    this.deliverToSet(this.clients.values(), encoded, options);
  }

  /**
   * Closes all active WebSocket connections cleanly.
   */
  disconnectAll(code = 1001, reason = "Server shutting down"): void {
    for (const client of [...this.clients.values()]) {
      client.close(code, reason);
      this._unregisterClient(client);
    }
  }

  private deliverToSet(
    targets: Iterable<ManagedWsClient> | undefined,
    encoded: string | Uint8Array,
    options?: WsBroadcastOptions,
  ): void {
    if (!targets) return;
    const exclude = toExcludeSet(options?.except);
    for (const client of targets) {
      if (exclude?.has(client.id)) continue;
      if (client.isOpen) {
        client.send(encoded);
      }
    }
  }
}
