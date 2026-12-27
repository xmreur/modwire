# Testing & Plugins

## Fast In-Memory HTTP Testing (`app.fetch()`)

Because Modwire's core is built on the Web Fetch API, you can test entire HTTP pipelines in milliseconds without opening sockets:

```ts
import { describe, expect, test } from "bun:test";
import { ModwireFactory } from "modwire";
import { AppModule } from "../src/app.module.ts";

describe("App", () => {
  test("GET /api/v1/health returns 200", async () => {
    const app = await ModwireFactory.create(AppModule, { metadata: false });
    app.setGlobalPrefix("/api/v1");

    const res = await app.fetch(new Request("http://localhost/api/v1/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });

    await app.close();
  });
});
```

### Simulating Client Socket IPs in Tests

Pass `{ remoteAddress }` as the second argument to `app.fetch()` to test `ctx.ip` and `rateLimitMiddleware`:

```ts
const res = await app.fetch(new Request("http://localhost/api/v1/login"), {
  remoteAddress: "203.0.113.10",
});
```

---

## Mocking Providers (`Test.createTestingModule()`)

`Test.createTestingModule()` compiles a module graph with graph-wide provider overrides — including providers declared inside deeply imported feature modules:

```ts
import { Test } from "modwire";
import { Database, getDatabaseToken } from "modwire/database";

const mod = await Test.createTestingModule({
  imports: [UsersModule],
})
  .overrideProvider(EmailService)
  .useValue({ send: async () => "mocked" })
  .overrideProvider(UsersRepository)
  .useClass(InMemoryUsersRepository)
  .overrideProvider(CONFIG_TOKEN)
  .useFactory(() => ({ env: "test" }))
  .overrideProvider(Database)
  .useValue(new Database(mockDbClient))
  .overrideProvider(getDatabaseToken("analytics"))
  .useValue(new Database(mockAnalyticsClient))
  .compile();

try {
  const res = await mod.fetch(new Request("http://localhost/users"));
  expect(res.status).toBe(200);
} finally {
  await mod.close();
}
```

Supports `.useValue()`, `.useClass()`, and `.useFactory()`.

### Testing Real Server Adapters

When testing an HTTP adapter (`Bun`, `Node`, or `Deno`), bind an ephemeral port (`port: 0`), disable signal handlers and banners, and always clean up in `finally`:

```ts
const handle = await app.listen({
  port: 0,
  gracefulShutdown: false,
  banner: false,
});
try {
  const res = await fetch(`${handle.url}health`);
  expect(res.status).toBe(200);
} finally {
  await app.close();
}
```

---

## Plugins (`ModwirePlugin`)

Extend Modwire without modifying core using the `ModwirePlugin` interface:

```ts
import type { ModwirePlugin } from "modwire";

export const metricsPlugin: ModwirePlugin = {
  name: "metrics",
  providers: [MetricsService],
  middleware: [MetricsMiddleware],

  onInit(ctx) {
    // Runs during app.init() before module compilation
    ctx.addMiddleware(requestCounterMiddleware);
  },

  extendOpenApi(doc) {
    return {
      ...doc,
      info: { ...doc.info, description: "Instrumented with metrics" },
    };
  },

  async onClose() {
    // Runs during app.close() in reverse plugin registration order
    await flushMetrics();
  },
};
```

Register plugins via `AppOptions.plugins`:

```ts
const app = await ModwireFactory.create(AppModule, {
  plugins: [metricsPlugin],
});
```
