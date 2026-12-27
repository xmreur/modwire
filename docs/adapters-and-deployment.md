# Runtime Adapters & Deployment

Modwire's core is completely runtime-independent. You write your application once against Web Fetch APIs and deploy it on **Bun**, **Node.js**, **Deno**, or any Fetch-compatible edge runtime.

## Bootstrapping with `ModwireFactory`

```ts
import { ModwireFactory } from "modwire";
import { AppModule } from "./app.module.ts";

async function bootstrap() {
  const app = await ModwireFactory.create(AppModule, {
    openapi: { title: "My API", version: "1.0.0", docs: true },
    maxBodyBytes: 1024 * 1024, // 1 MiB default
  });

  // Fluent post-create configuration (must be called before app.listen())
  app.setGlobalPrefix("/api/v1");
  app.enableCors({ origin: ["https://app.example.com"], credentials: true });
  app.enableSecurityHeaders({ hstsMaxAge: 31_536_000 });
  app.use(customMiddleware);

  await app.listen({
    port: Number(process.env.PORT ?? 3000),
    hostname: "0.0.0.0",
  });
}

bootstrap();
```

> Calling `app.use()`, `app.enableCors()`, `app.enableSecurityHeaders()`, or `app.setGlobalPrefix()` after `app.listen()` throws `ModwireError("APP_ALREADY_LISTENING")`.

---

## Runtime Adapters

Calling `app.listen()` automatically loads the matching adapter for the current runtime without importing runtime-specific APIs in core:

| Runtime | Auto-Selected Adapter | Underlying API | Socket IP (`ctx.ip`) |
| --- | --- | --- | --- |
| **Bun** | `modwire/adapters/bun` | `Bun.serve` | `server.requestIP(req)?.address` |
| **Deno** | `modwire/adapters/deno` | `Deno.serve` | `info.remoteAddr.hostname` |
| **Node.js** | `modwire/adapters/node` | `node:http` | `req.socket.remoteAddress` |

### Using an Adapter Explicitly or Custom `ServerAdapter`

```ts
import { serve } from "modwire/adapters/node";

const app = await ModwireFactory.create(AppModule, {
  adapter: serve,
});
await app.listen(3000);
```

### Serverless & Edge Runtimes (Cloudflare Workers, Vercel Edge, etc.)

Because `autoLoadMetadata()` uses a guarded dynamic `node:fs` import, non-FS edge runtimes skip disk loading gracefully. Pass pre-generated metadata (or `metadata: false`) and export `app.fetch`:

```ts
import { ModwireFactory } from "modwire";
import { AppModule } from "./app.module.ts";
import metadata from "../.modwire/metadata.json" with { type: "json" };

const appPromise = ModwireFactory.create(AppModule, { metadata });

export default {
  async fetch(request: Request): Promise<Response> {
    const app = await appPromise;
    return app.fetch(request);
  },
};
```

---

## Production Builds

```bash
modwire build --entry src/main.ts --outdir dist
```

This produces:
- `dist/main.js` (+ external source map)
- `dist/metadata.json` (auto-loaded at runtime via `autoLoadMetadata()`, or override path with `MODWIRE_METADATA_PATH`)

Run in production with zero TypeScript compiler dependency:

```bash
bun run dist/main.js   # or: node dist/main.js / deno run -A dist/main.js
```

## Graceful Shutdown

By default, `app.listen()` registers `SIGINT` and `SIGTERM` handlers (`gracefulShutdown: true`):
1. Stops accepting new connections on the active server adapter.
2. Runs `onModuleDestroy()` and `onApplicationShutdown()` on all singletons in reverse creation order (including closing database pools/connections).
3. Runs plugin `onClose()` hooks.

You can also trigger shutdown programmatically at any time via `await app.close()`.
