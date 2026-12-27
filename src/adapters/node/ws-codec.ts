import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WsPreparedUpgrade, WsRawSocket } from "../../core/ws-bridge.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeServerFrame(
  opcode: number,
  payload: Uint8Array,
): Uint8Array {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len < 65536) {
    headerLen = 4;
  } else if (len >= 65536) {
    headerLen = 10;
  }

  const frame = new Uint8Array(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  if (len < 126) {
    frame[1] = len;
  } else if (len < 65536) {
    frame[1] = 126;
    frame[2] = (len >> 8) & 0xff;
    frame[3] = len & 0xff;
  } else {
    frame[1] = 127;
    const big = BigInt(len);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setBigUint64(2, big, false);
  }

  frame.set(payload, headerLen);
  return frame;
}

function encodeClosePayload(code = 1000, reason = ""): Uint8Array {
  const reasonBytes = textEncoder.encode(reason);
  const buf = new Uint8Array(2 + reasonBytes.byteLength);
  buf[0] = (code >> 8) & 0xff;
  buf[1] = code & 0xff;
  buf.set(reasonBytes, 2);
  return buf;
}

export function writeHttpRejection(socket: Duplex, response: Response): void {
  void (async () => {
    const body = await response.text();
    const statusText = response.statusText || "Error";
    const lines = [`HTTP/1.1 ${response.status} ${statusText}`];
    response.headers.forEach((v, k) => {
      lines.push(`${k}: ${v}`);
    });
    lines.push(`content-length: ${Buffer.byteLength(body)}`);
    lines.push("connection: close");
    socket.write(`${lines.join("\r\n")}\r\n\r\n${body}`);
    socket.end();
  })();
}

/**
 * Completes an RFC 6455 WebSocket upgrade on a Node.js `node:http` socket
 * with zero third-party dependencies.
 */
export function acceptNodeWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  prepared: WsPreparedUpgrade,
): void {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key.length === 0) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  const acceptKey = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "",
      "",
    ].join("\r\n"),
  );

  let closed = false;
  let buffer: Buffer = Buffer.alloc(0);
  let fragmentedOpcode: number | null = null;
  let fragmentedChunks: Buffer[] = [];
  let fragmentedSize = 0;

  const emitClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    void prepared.onClose(code, reason);
  };

  const rawSocket: WsRawSocket = {
    send(data) {
      if (closed || socket.destroyed) return;
      if (typeof data === "string") {
        socket.write(encodeServerFrame(0x1, textEncoder.encode(data)));
      } else {
        socket.write(encodeServerFrame(0x2, data));
      }
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      if (!socket.destroyed) {
        socket.write(encodeServerFrame(0x8, encodeClosePayload(code, reason)));
        socket.end();
      }
      emitClose(code, reason);
    },
  };

  const processBuffer = () => {
    while (!closed && buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          rawSocket.close(1009, "Message too big");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > prepared.maxPayloadBytes) {
        rawSocket.close(1009, "Message too big");
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const maskOffset = offset;
        const dataOffset = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = buffer[dataOffset + i]! ^ buffer[maskOffset + (i & 3)]!;
        }
      } else {
        buffer.copy(payload, 0, offset, offset + payloadLen);
      }

      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        // Close frame
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason =
          payload.length > 2 ? textDecoder.decode(payload.subarray(2)) : "";
        if (!socket.destroyed) {
          socket.write(encodeServerFrame(0x8, encodeClosePayload(code, reason)));
          socket.end();
        }
        emitClose(code, reason);
        return;
      }

      if (opcode === 0x9) {
        // Ping -> Pong
        if (!socket.destroyed) {
          socket.write(encodeServerFrame(0xa, payload));
        }
        continue;
      }

      if (opcode === 0xa) {
        // Pong -> ignore
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          const out =
            opcode === 0x1
              ? textDecoder.decode(payload)
              : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
          void prepared.onMessage(out);
        } else {
          fragmentedOpcode = opcode;
          fragmentedChunks = [payload];
          fragmentedSize = payload.byteLength;
        }
      } else if (opcode === 0x0 && fragmentedOpcode !== null) {
        fragmentedSize += payload.byteLength;
        if (fragmentedSize > prepared.maxPayloadBytes) {
          rawSocket.close(1009, "Message too big");
          return;
        }
        fragmentedChunks.push(payload);
        if (fin) {
          const combined = Buffer.concat(fragmentedChunks);
          const op = fragmentedOpcode;
          fragmentedOpcode = null;
          fragmentedChunks = [];
          fragmentedSize = 0;
          const out =
            op === 0x1
              ? textDecoder.decode(combined)
              : new Uint8Array(
                  combined.buffer,
                  combined.byteOffset,
                  combined.byteLength,
                );
          void prepared.onMessage(out);
        }
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    processBuffer();
  });

  socket.on("close", () => {
    emitClose(1006, "");
  });

  socket.on("error", (err: Error) => {
    void prepared.onError(err);
    emitClose(1006, err.message);
  });

  void prepared.onOpen(rawSocket);

  if (head.length > 0) {
    buffer = Buffer.from(head);
    processBuffer();
  }
}
