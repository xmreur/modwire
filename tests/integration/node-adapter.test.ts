import { describe, expect, test } from "bun:test";
import { serve } from "../../src/adapters/node/index.ts";
import {
  App,
  Body,
  Controller,
  Get,
  HttpCode,
  Module,
  Post,
} from "../../src/index.ts";

describe("Node.js Runtime Adapter (node:http)", () => {
  test("serves GET, POST JSON, and 404 over node:http and stops cleanly", async () => {
    @Controller("/node-demo")
    class NodeDemoController {
      @Get("/")
      hello() {
        return { runtime: "node-adapter" };
      }

      @Post("/echo")
      @HttpCode(201)
      echo(@Body() body: { msg: string }) {
        return { echoed: body.msg };
      }
    }

    @Module({ controllers: [NodeDemoController] })
    class NodeDemoModule {}

    const app = new App({ module: NodeDemoModule });
    const handle = await serve(app, {
      port: 0,
      gracefulShutdown: false,
      banner: false,
    });

    try {
      const getRes = await fetch(`${handle.url}node-demo`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ runtime: "node-adapter" });

      const postRes = await fetch(`${handle.url}node-demo/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ msg: "hello" }),
      });
      expect(postRes.status).toBe(201);
      expect(await postRes.json()).toEqual({ echoed: "hello" });

      const missing = await fetch(`${handle.url}nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.stop();
    }
  });
});
