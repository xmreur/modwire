# WebSockets (`modwire/ws`)

`modwire/ws` provides first-class, zero-dependency WebSocket gateways with constructor DI, route parameters, upgrade authentication, structured event routing (`@OnMessage`), rooms, broadcasting (`WsServer`), and native support across **Bun**, **Node.js**, and **Deno** runtime adapters.

---

## Quick Start

1. Decorate a gateway class with `@WebSocketGateway(path)`.
2. Register it via `WsModule.forRoot({ global: true, gateways: [ChatGateway] })`.
3. Start your app normally with `app.listen(...)` — zero extra WebSocket wiring required in `main.ts`.

```ts
import { Module } from "modwire";
import {
  OnConnect,
  OnDisconnect,
  OnError,
  OnMessage,
  WebSocketGateway,
  WsModule,
  WsServer,
  type WsClient,
  type WsUpgradeContext,
} from "modwire/ws";
import { z } from "zod";

const SendMessageSchema = z.object({
  text: z.string().min(1).max(2000),
});

@WebSocketGateway("/ws/chat/:roomId")
export class ChatGateway {
  constructor(
    private readonly ws: WsServer,
    private readonly auth: AuthService,
  ) {}

  // Optional upgrade guard — return false (or throw / return Response) to reject before upgrading
  async onUpgrade(ctx: WsUpgradeContext): Promise<boolean> {
    const token = ctx.query.get("token") ?? ctx.headers.get("authorization")?.slice(7);
    if (!token) return false;
    ctx.data.user = await this.auth.verify(token);
    return true;
  }

  @OnConnect()
  handleConnect(client: WsClient) {
    const room = client.params.roomId!;
    client.join(room);
    this.ws.to(room).emit("user:joined", { id: client.id }, { except: client.id });
  }

  // Matches JSON `{ event: "chat:send", data: { text: "..." } }` and validates with Zod/Standard Schema
  @OnMessage("chat:send", SendMessageSchema)
  handleChat(client: WsClient, payload: z.infer<typeof SendMessageSchema>) {
    const room = client.params.roomId!;
    this.ws.to(room).emit("chat:message", {
      from: client.data.user,
      text: payload.text,
    });
  }

  // Fallback handler for raw text or binary frames (no event name)
  @OnMessage()
  handleRaw(client: WsClient, raw: string | Uint8Array) {
    client.send(raw);
  }

  @OnError()
  handleError(client: WsClient, error: Error) {
    client.emit("error", { message: error.message });
  }

  @OnDisconnect()
  handleDisconnect(client: WsClient) {
    const room = client.params.roomId!;
    this.ws.to(room).emit("user:left", { id: client.id });
  }
}

@Module({
  imports: [
    WsModule.forRoot({
      global: true,
      gateways: [ChatGateway],
    }),
  ],
  providers: [AuthService],
})
export class AppModule {}
```

---

## Feature Module Gateways (`WsModule.register`)

Call `WsModule.forRoot({ global: true })` once in `AppModule`, and register feature gateways in their own modules with `WsModule.register(...)`:

```ts
@Module({
  imports: [
    WsModule.register({
      gateways: [NotificationsGateway],
      imports: [NotificationsServiceModule],
    }),
  ],
})
export class NotificationsModule {}
```

---

## Options (`WsModule.forRoot`)

| Option | Default | Description |
| --- | --- | --- |
| `gateways` | `[]` | Gateway classes decorated with `@WebSocketGateway(...)` |
| `maxPayloadBytes` | `1_048_576` (1 MiB) | Default max incoming message size in bytes (overridable per gateway) |
| `useGlobalPrefix` | `false` | When `true`, prepends `app.setGlobalPrefix(...)` to gateway paths |
| `global` | `true` | Export `WsServer` globally across all modules |

---

## `WsClient` & `WsServer` API

### `WsClient` (per connection)

| Member | Description |
| --- | --- |
| `id` | Unique connection ID |
| `url`, `headers`, `query`, `params`, `ip` | Upgrade request metadata & matched route params |
| `data` | Mutable per-connection bag populated in `onUpgrade` / `@OnConnect` |
| `rooms` | `ReadonlySet<string>` of currently joined rooms |
| `send(payload)` | Send raw `string`, `Uint8Array`, or JSON-serialized object |
| `emit(event, data)` | Send `{ event, data }` JSON envelope |
| `join(room)` / `leave(room)` | Join or leave a named room (cleaned up automatically on disconnect) |
| `close(code?, reason?)` | Close the WebSocket connection |

### `WsServer` (injectable broadcast/room manager)

| Method | Description |
| --- | --- |
| `to(room).emit(event, data, opts?)` | Emit `{ event, data }` to all clients in `room` (`opts.except` excludes ID(s)) |
| `to(room).send(payload, opts?)` | Send raw text/binary/JSON to all clients in `room` |
| `broadcast(event, data, opts?)` | Emit `{ event, data }` to all connected clients |
| `broadcastRaw(payload, opts?)` | Send raw text/binary/JSON to all connected clients |
| `getClient(id)` / `getClients(room?)` | Look up connected clients |
| `disconnectAll(code?, reason?)` | Close all connections (called automatically on `app.close()`) |

---

## Runtime Adapter Support

`modwire/ws` works out of the box with zero external dependencies across all three adapters:

- **Bun** (`modwire/adapters/bun`): Native `Bun.serve({ websocket })` + `server.upgrade()`.
- **Node.js** (`modwire/adapters/node`): Native `node:http` `server.on("upgrade")` with Modwire's built-in RFC 6455 handshake & frame codec.
- **Deno** (`modwire/adapters/deno`): Native `Deno.upgradeWebSocket(request)`.
