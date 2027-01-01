import { describe, expect, test } from "bun:test";
import { serve as serveNode } from "../../src/adapters/node/adapter.ts";
import {
  App,
  Body,
  Controller,
  Ctx,
  formatSseComment,
  formatSseEvent,
  Get,
  Header,
  Module,
  Post,
  RequestContext,
  Sse,
  UseMiddleware,
  type SseEvent,
} from "../../src/index.ts";

describe("SSE wire formatting", () => {
  test("formats JSON, multiline string data, metadata fields, comments, and sanitizes header newlines", () => {
    expect(formatSseEvent({ data: { ok: true }, event: "update", id: "42", retry: 3000 })).toBe(
      'event: update\nid: 42\nretry: 3000\ndata: {"ok":true}\n\n',
    );

    expect(formatSseEvent({ data: "line1\nline2\r\nline3", comment: "note" })).toBe(
      ": note\ndata: line1\ndata: line2\ndata: line3\n\n",
    );

    // Strips CR/LF from event & id to prevent frame injection
    expect(formatSseEvent({ event: "foo\nbar", id: "1\r\n2", data: "x" })).toBe(
      "event: foo bar\nid: 1 2\ndata: x\n\n",
    );

    expect(formatSseComment("ping")).toBe(": ping\n\n");
    expect(formatSseComment()).toBe(": keep-alive\n\n");
  });
});

describe("Server-Sent Events (ctx.sse() / @Sse())", () => {
  test("streams typed events via ctx.sse() producer, exposes Last-Event-ID, and runs cleanup on close()", async () => {
    const cleanups: string[] = [];

    @Controller("/events")
    class EventsController {
      @Get("/push")
      push(@Ctx() ctx: RequestContext) {
        return ctx.sse<{ seq: number; resumedFrom?: string }>(
          (stream) => {
            stream.onClose(() => {
              cleanups.push("onClose");
            });

            stream.send({
              event: "connected",
              id: "1",
              data: { seq: 1, resumedFrom: stream.lastEventId },
            });
            stream.comment("checkpoint");
            stream.send({
              event: "done",
              id: "2",
              data: { seq: 2 },
            });
            stream.close();

            // Subsequent sends after close() are no-ops returning false
            expect(stream.send({ data: { seq: 3 } })).toBe(false);
            expect(stream.closed).toBe(true);

            return () => {
              cleanups.push("returnedCleanup");
            };
          },
          { heartbeatMs: false, retry: 2500 },
        );
      }
    }

    @Module({ controllers: [EventsController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });
    const res = await app.fetch(
      new Request("http://localhost/events/push", {
        headers: { "last-event-id": "99" },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const text = await res.text();
    expect(text).toBe(
      [
        "retry: 2500\n\n",
        'event: connected\nid: 1\ndata: {"seq":1,"resumedFrom":"99"}\n\n',
        ": checkpoint\n\n",
        'event: done\nid: 2\ndata: {"seq":2}\n\n',
      ].join(""),
    );
    expect(cleanups).toContain("onClose");
    expect(cleanups).toContain("returnedCleanup");
  });

  test("supports POST-based SSE streaming via ctx.sse() (e.g. AI/LLM token streaming)", async () => {
    @Controller("/chat")
    class ChatController {
      @Post("/stream")
      streamChat(
        @Body() body: { prompt: string },
        @Ctx() ctx: RequestContext,
      ) {
        async function* generateTokens(): AsyncGenerator<SseEvent<{ token: string }>> {
          for (const word of body.prompt.split(" ")) {
            yield { event: "token", data: { token: word } };
          }
        }
        return ctx.sse(generateTokens(), { heartbeatMs: false });
      }
    }

    @Module({ controllers: [ChatController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });
    const res = await app.fetch(
      new Request("http://localhost/chat/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello modwire" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(await res.text()).toBe(
      'event: token\ndata: {"token":"hello"}\n\nevent: token\ndata: {"token":"modwire"}\n\n',
    );
  });

  test("streams AsyncGenerator via @Sse(), merges headers/cookies, and supports HEAD without running generator", async () => {
    let generatorStarted = false;

    @Controller("/jobs")
    class JobsController {
      @Sse("/:id/progress", { heartbeatMs: false })
      @Header("x-stream-version", "1")
      @UseMiddleware(async (ctx, next) => {
        ctx.setCookie("stream", "active", { path: "/" });
        return next();
      })
      async *progress(): AsyncGenerator<SseEvent<{ pct: number }>> {
        generatorStarted = true;
        yield { event: "progress", id: "1", data: { pct: 50 } };
        yield { event: "progress", id: "2", data: { pct: 100 } };
      }
    }

    @Module({ controllers: [JobsController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });

    // HEAD request returns SSE headers without executing the generator body
    const headRes = await app.fetch(
      new Request("http://localhost/jobs/abc/progress", { method: "HEAD" }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(headRes.headers.get("x-stream-version")).toBe("1");
    expect(await headRes.text()).toBe("");
    expect(generatorStarted).toBe(false);

    // GET request streams all yielded events and merges route/ctx headers & cookies
    const res = await app.fetch(new Request("http://localhost/jobs/abc/progress"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-stream-version")).toBe("1");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("stream=active"))).toBe(true);
    expect(generatorStarted).toBe(true);
    expect(await res.text()).toBe(
      'event: progress\nid: 1\ndata: {"pct":50}\n\nevent: progress\nid: 2\ndata: {"pct":100}\n\n',
    );
  });

  test("sends heartbeat keep-alive frames and cleans up timer on abort", async () => {
    let closedCount = 0;

    @Controller("/live")
    class LiveController {
      @Get("/heartbeat")
      heartbeat(@Ctx() ctx: RequestContext) {
        return ctx.sse(
          (stream) => {
            stream.onClose(() => {
              closedCount++;
            });
          },
          { heartbeatMs: 25, heartbeatComment: "hb" },
        );
      }
    }

    @Module({ controllers: [LiveController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });
    const abortController = new AbortController();
    const res = await app.fetch(
      new Request("http://localhost/live/heartbeat", {
        signal: abortController.signal,
      }),
    );

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe(": hb\n\n");

    // Abort client request -> stream closes and runs onClose once
    abortController.abort();
    const afterAbort = await reader.read();
    expect(afterAbort.done).toBe(true);
    expect(closedCount).toBe(1);
    reader.releaseLock();
  });

  test("triggers finally cleanup inside @Sse() AsyncGenerator when client cancels stream", async () => {
    let finallyRan = false;

    @Controller("/live")
    class LiveController {
      @Sse("/ticks", { heartbeatMs: false })
      async *ticks(): AsyncGenerator<SseEvent<number>> {
        try {
          let i = 0;
          while (true) {
            yield { event: "tick", data: i++ };
            await new Promise((r) => setTimeout(r, 200));
          }
        } finally {
          finallyRan = true;
        }
      }
    }

    @Module({ controllers: [LiveController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });
    const res = await app.fetch(new Request("http://localhost/live/ticks"));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("event: tick\ndata: 0\n\n");

    await reader.cancel();
    // Wait a tick for iterator.return() microtask to run finally block
    await new Promise((r) => setTimeout(r, 20));
    expect(finallyRan).toBe(true);
  });

  test("propagates client disconnect abort over real HTTP via Node.js adapter", async () => {
    let serverAborted = false;

    @Controller("/node-sse")
    class NodeSseController {
      @Get("/stream")
      stream(@Ctx() ctx: RequestContext) {
        return ctx.sse<{ hello: string }>(
          (stream) => {
            stream.send({ event: "ready", data: { hello: "node" } });
            stream.onClose(() => {
              serverAborted = true;
            });
          },
          { heartbeatMs: false },
        );
      }
    }

    @Module({ controllers: [NodeSseController] })
    class AppModule {}

    const app = await App.create(AppModule, { metadata: false });
    const handle = await serveNode(app, {
      port: 0,
      gracefulShutdown: false,
      banner: false,
    });

    try {
      const ac = new AbortController();
      const res = await fetch(`${handle.url}node-sse/stream`, {
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const chunk = await reader.read();
      expect(decoder.decode(chunk.value)).toBe('event: ready\ndata: {"hello":"node"}\n\n');

      ac.abort();
      await reader.cancel().catch(() => {});

      // Poll briefly for TCP FIN to propagate to Node server
      const deadline = Date.now() + 1000;
      while (!serverAborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(serverAborted).toBe(true);
    } finally {
      await handle.stop();
    }
  });
});
