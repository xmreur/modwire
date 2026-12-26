import { describe, expect, test } from "bun:test";
import { serve } from "../../src/adapters/bun/index.ts";
import {
  App,
  Controller,
  Get,
  Injectable,
  Module,
  type OnApplicationShutdown,
} from "../../src/index.ts";

describe("Bun Runtime Adapter", () => {
  test("serves real HTTP traffic via Bun.serve and runs graceful shutdown on stop()", async () => {
    let shutdownCalled = false;

    @Injectable()
    class LifecycleTracker implements OnApplicationShutdown {
      onApplicationShutdown() {
        shutdownCalled = true;
      }
    }

    @Controller("/hello")
    class HelloController {
      constructor(public readonly tracker: LifecycleTracker) {}

      @Get("/")
      greet() {
        return { message: "hello from bun adapter" };
      }
    }

    @Module({
      providers: [LifecycleTracker],
      controllers: [HelloController],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    const handle = await serve(app, { port: 0, gracefulShutdown: false });

    try {
      const res = await fetch(`${handle.url}hello`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ message: "hello from bun adapter" });

      const missing = await fetch(`${handle.url}missing`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.stop(true);
    }

    expect(shutdownCalled).toBe(true);
  });
});
