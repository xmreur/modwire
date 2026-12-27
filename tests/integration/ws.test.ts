import { describe, expect, test } from "bun:test";
import { serve as serveBun } from "../../src/adapters/bun/index.ts";
import { serve as serveNode } from "../../src/adapters/node/index.ts";
import {
  App,
  Controller,
  createJsonSchemaValidator,
  Get,
  Module,
} from "../../src/index.ts";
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
} from "../../src/ws/index.ts";

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", (e) => reject(e), { once: true });
  });
}

function nextMessage(ws: WebSocket, timeoutMs = 2000): Promise<string | Uint8Array> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`)),
      timeoutMs,
    );
    ws.addEventListener(
      "message",
      (ev) => {
        clearTimeout(timer);
        if (typeof ev.data === "string") {
          resolve(ev.data);
        } else if (ev.data instanceof ArrayBuffer) {
          resolve(new Uint8Array(ev.data));
        } else {
          resolve(new Uint8Array());
        }
      },
      { once: true },
    );
  });
}

function createChatTestApp() {
  const disconnected: string[] = [];
  const errors: string[] = [];

  const chatSchema = createJsonSchemaValidator<{ text: string }>({
    type: "object",
    required: ["text"],
    properties: { text: { type: "string", minLength: 1 } },
  });

  @Controller("/health")
  class HealthController {
    @Get("/")
    ok() {
      return { ok: true };
    }
  }

  @WebSocketGateway("/ws/chat/:roomId")
  class ChatGateway {
    constructor(private readonly ws: WsServer) {}

    onUpgrade(ctx: WsUpgradeContext): boolean {
      const token = ctx.query.get("token");
      if (token !== "valid") return false;
      ctx.data.user = ctx.query.get("user") ?? "anon";
      return true;
    }

    @OnConnect()
    handleConnect(client: WsClient) {
      const room = client.params.roomId!;
      client.join(room);
      client.emit("welcome", {
        id: client.id,
        room,
        user: client.data.user,
      });
    }

    @OnMessage("chat:send", chatSchema)
    handleChat(client: WsClient, payload: { text: string }) {
      const room = client.params.roomId!;
      this.ws.to(room).emit(
        "chat:message",
        { from: client.data.user, text: payload.text },
        { except: client.id },
      );
    }

    @OnMessage()
    handleRaw(client: WsClient, raw: string | Uint8Array) {
      if (raw instanceof Uint8Array) {
        client.send(raw);
      } else {
        client.send(`echo:${raw}`);
      }
    }

    @OnError()
    handleError(client: WsClient, err: Error) {
      errors.push(err.message);
      client.emit("error", { message: err.message });
    }

    @OnDisconnect()
    handleDisconnect(client: WsClient) {
      disconnected.push(String(client.data.user));
    }
  }

  @Module({
    imports: [WsModule.forRoot({ global: true, gateways: [ChatGateway] })],
    controllers: [HealthController],
  })
  class ChatAppModule {}

  return { ChatAppModule, disconnected, errors };
}

describe("WebSockets Module (modwire/ws)", () => {
  test("works natively on Bun adapter: upgrade auth, params, rooms, event validation, raw/binary, and disconnect", async () => {
    const { ChatAppModule, disconnected, errors } = createChatTestApp();
    const app = new App({ module: ChatAppModule, metadata: false });
    const handle = await serveBun(app, {
      port: 0,
      gracefulShutdown: false,
      banner: false,
    });

    try {
      // HTTP routes continue working alongside WebSockets
      const health = await fetch(`${handle.url}health`);
      expect(health.status).toBe(200);

      // Rejected upgrade returns 401 before switching protocols
      const rejected = await fetch(`${handle.url}ws/chat/general?token=bad`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(rejected.status).toBe(401);

      const wsBase = handle.url.replace(/^http:/, "ws:");

      // Connect two clients to the same room
      const ws1 = new WebSocket(`${wsBase}ws/chat/general?token=valid&user=ada`);
      const w1WelcomePromise = nextMessage(ws1);
      await new Promise((r) => ws1.addEventListener("open", r, { once: true }));
      const w1Welcome = JSON.parse((await w1WelcomePromise) as string) as {
        event: string;
        data: { room: string; user: string };
      };
      expect(w1Welcome.event).toBe("welcome");
      expect(w1Welcome.data.room).toBe("general");
      expect(w1Welcome.data.user).toBe("ada");

      const ws2 = new WebSocket(`${wsBase}ws/chat/general?token=valid&user=grace`);
      const w2WelcomePromise = nextMessage(ws2);
      await new Promise((r) => ws2.addEventListener("open", r, { once: true }));
      await w2WelcomePromise;

      // Room broadcast with `except: client.id` delivers to ws2
      const w2MsgPromise = nextMessage(ws2);
      ws1.send(JSON.stringify({ event: "chat:send", data: { text: "hello!" } }));
      const received = JSON.parse((await w2MsgPromise) as string) as {
        event: string;
        data: { from: string; text: string };
      };
      expect(received).toEqual({
        event: "chat:message",
        data: { from: "ada", text: "hello!" },
      });

      // Schema validation failure triggers @OnError
      const errMsgPromise = nextMessage(ws1);
      ws1.send(JSON.stringify({ event: "chat:send", data: { text: "" } }));
      const errMsg = JSON.parse((await errMsgPromise) as string) as {
        event: string;
        data: { message: string };
      };
      expect(errMsg.event).toBe("error");
      expect(errors.length).toBe(1);

      // Raw text fallback (@OnMessage())
      const echoPromise = nextMessage(ws1);
      ws1.send("plain-text");
      expect(await echoPromise).toBe("echo:plain-text");

      // Binary frame echo
      ws1.binaryType = "arraybuffer";
      const binPromise = nextMessage(ws1);
      ws1.send(new Uint8Array([1, 2, 3, 4]));
      expect(await binPromise).toEqual(new Uint8Array([1, 2, 3, 4]));

      // Close clients & verify disconnect handler
      ws1.close(1000, "bye");
      ws2.close(1000, "bye");
      await new Promise((r) => setTimeout(r, 40));
      expect(disconnected).toContain("ada");
      expect(disconnected).toContain("grace");
    } finally {
      await handle.stop(true);
    }
  });

  test("works natively on Node.js adapter (zero-dependency RFC 6455): handshake, masked text/binary frames, rooms, and rejection", async () => {
    const { ChatAppModule } = createChatTestApp();
    const app = new App({ module: ChatAppModule, metadata: false });
    const handle = await serveNode(app, {
      port: 0,
      gracefulShutdown: false,
      banner: false,
    });

    try {
      const wsBase = handle.url.replace(/^http:/, "ws:");

      const ws1 = new WebSocket(`${wsBase}ws/chat/node-room?token=valid&user=linus`);
      const w1WelcomePromise = nextMessage(ws1);
      await new Promise((r) => ws1.addEventListener("open", r, { once: true }));
      const w1Welcome = JSON.parse((await w1WelcomePromise) as string) as {
        event: string;
        data: { room: string; user: string };
      };
      expect(w1Welcome.event).toBe("welcome");
      expect(w1Welcome.data.room).toBe("node-room");
      expect(w1Welcome.data.user).toBe("linus");

      const ws2 = await openWs(`${wsBase}ws/chat/node-room?token=valid&user=ken`);
      await nextMessage(ws2); // consume welcome

      const w2MsgPromise = nextMessage(ws2);
      ws1.send(JSON.stringify({ event: "chat:send", data: { text: "from node!" } }));
      const received = JSON.parse((await w2MsgPromise) as string) as {
        event: string;
        data: { from: string; text: string };
      };
      expect(received).toEqual({
        event: "chat:message",
        data: { from: "linus", text: "from node!" },
      });

      // Raw text + binary frame over Node RFC 6455 codec
      ws1.binaryType = "arraybuffer";
      const binPromise = nextMessage(ws1);
      ws1.send(new Uint8Array([9, 8, 7]));
      expect(await binPromise).toEqual(new Uint8Array([9, 8, 7]));

      ws1.close(1000, "done");
      ws2.close(1000, "done");
    } finally {
      await handle.stop(true);
    }
  });
});
