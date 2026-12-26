import {
  App,
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  type Middleware,
} from "../../src/index.ts";

@Injectable()
class SingletonService {
  getGreeting(name: string) {
    return { hello: name };
  }
}

@Injectable({ scope: "request" })
class RequestService {
  readonly createdAt = Date.now();
}

const passthroughMiddleware: Middleware = (_ctx, next) => next();

@Controller("/bench")
class BenchController {
  constructor(private readonly svc: SingletonService) {}

  @Get("/static")
  staticRoute() {
    return { ok: true };
  }

  @Get("/param/:id")
  paramRoute(@Param("id") id: string) {
    return this.svc.getGreeting(id);
  }
}

@Controller("/bench-req")
class RequestScopedBenchController {
  constructor(private readonly reqSvc: RequestService) {}

  @Get("/")
  handle() {
    return { ts: this.reqSvc.createdAt };
  }
}

@Module({
  providers: [SingletonService, RequestService],
  controllers: [BenchController, RequestScopedBenchController],
})
class BenchModule {}

async function runBench(
  name: string,
  iterations: number,
  fn: () => Promise<Response>,
): Promise<void> {
  // Warmup
  for (let i = 0; i < 500; i++) {
    await fn();
  }

  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    await fn();
  }
  const elapsedMs = performance.now() - start;
  const rps = Math.round((iterations / elapsedMs) * 1000);
  const avgUs = ((elapsedMs * 1000) / iterations).toFixed(2);
  console.log(
    `${name.padEnd(32)} ${rps.toLocaleString().padStart(10)} req/s  (${avgUs} µs/req)`,
  );
}

const app = new App({ module: BenchModule });
await app.init();

const appWithMw = new App({
  module: BenchModule,
  middleware: [passthroughMiddleware, passthroughMiddleware],
});
await appWithMw.init();

const ITERATIONS = 20_000;
const staticReq = new Request("http://localhost/bench/static");
const paramReq = new Request("http://localhost/bench/param/42");
const reqScopeReq = new Request("http://localhost/bench-req");

console.log(`Modwire app.fetch() benchmark (${ITERATIONS.toLocaleString()} iterations each):\n`);
await runBench("Static JSON (singleton)", ITERATIONS, () => app.fetch(staticReq));
await runBench("Param JSON (singleton)", ITERATIONS, () => app.fetch(paramReq));
await runBench("Static + 2 middleware", ITERATIONS, () => appWithMw.fetch(staticReq));
await runBench("Request-scoped controller", ITERATIONS, () => app.fetch(reqScopeReq));

await app.close();
await appWithMw.close();
