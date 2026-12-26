import { describe, expect, test } from "bun:test";
import {
  Controller,
  createToken,
  DependencyResolutionError,
  Get,
  Inject,
  Injectable,
  Module,
  Optional,
  ScopeCompatibilityError,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from "../../src/index.ts";
import { Container, RequestContainer } from "../../src/container/container.ts";
import { ModuleCompiler } from "../../src/modules/compiler.ts";

describe("DI Container", () => {
  test("resolves class, value, sync/async factory, existing alias, and @Optional providers", async () => {
    const CONFIG = createToken<{ env: string }>("CONFIG");
    const ASYNC_CLIENT = createToken<{ connected: boolean; env: string }>("ASYNC_CLIENT");
    const CLIENT_ALIAS = createToken<{ connected: boolean; env: string }>("CLIENT_ALIAS");

    @Injectable()
    class UsersService {
      constructor(
        @Inject(CONFIG) public readonly config: { env: string },
        @Inject(CLIENT_ALIAS)
        public readonly client: { connected: boolean; env: string },
        @Optional() @Inject("MISSING_OPTIONAL") public readonly opt?: string,
      ) {}
    }

    @Module({
      providers: [
        { provide: CONFIG, useValue: { env: "test" } },
        {
          provide: ASYNC_CLIENT,
          inject: [CONFIG],
          useFactory: async (cfg: { env: string }) => {
            await Bun.sleep(1);
            return { connected: true, env: cfg.env };
          },
        },
        { provide: CLIENT_ALIAS, useExisting: ASYNC_CLIENT },
        UsersService,
      ],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);
    const container = new Container(graph);
    container.validate();
    await container.initSingletons();

    const svc = container.getSingleton(UsersService);
    expect(svc.config.env).toBe("test");
    expect(svc.client).toEqual({ connected: true, env: "test" });
    expect(svc.opt).toBeUndefined();
    expect(container.getSingleton(CLIENT_ALIAS)).toBe(
      container.getSingleton(ASYNC_CLIENT),
    );
  });

  test("enforces singleton, request, and transient scopes accurately", async () => {
    let singletonCount = 0;
    let requestCount = 0;
    let transientCount = 0;

    @Injectable({ scope: "singleton" })
    class SingletonSvc {
      readonly id = ++singletonCount;
    }

    @Injectable({ scope: "request" })
    class RequestSvc {
      readonly id = ++requestCount;
      constructor(public readonly singleton: SingletonSvc) {}
    }

    @Injectable({ scope: "transient" })
    class TransientSvc {
      readonly id = ++transientCount;
      constructor(public readonly req: RequestSvc) {}
    }

    @Module({
      providers: [SingletonSvc, RequestSvc, TransientSvc],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);
    const container = new Container(graph);
    container.validate();
    await container.initSingletons();

    const req1 = new RequestContainer();
    const req2 = new RequestContainer();

    const r1a = await container.resolve(RequestSvc, AppModule, req1);
    const r1b = await container.resolve(RequestSvc, AppModule, req1);
    const r2 = await container.resolve(RequestSvc, AppModule, req2);

    expect(r1a).toBe(r1b);
    expect(r1a).not.toBe(r2);
    expect(r1a.singleton).toBe(r2.singleton);
    expect(singletonCount).toBe(1);
    expect(requestCount).toBe(2);

    const t1 = await container.resolve(TransientSvc, AppModule, req1);
    const t2 = await container.resolve(TransientSvc, AppModule, req1);
    expect(t1).not.toBe(t2);
    expect(t1.req).toBe(r1a);
    expect(t2.req).toBe(r1a);
    expect(transientCount).toBe(2);
  });

  test("enforces module boundaries and gives actionable hint for unexported providers", () => {
    @Injectable()
    class SecretService {}

    @Module({
      providers: [SecretService],
      // intentionally NOT exported
    })
    class SecretModule {}

    @Injectable()
    class ConsumerService {
      constructor(public readonly secret: SecretService) {}
    }

    @Module({
      imports: [SecretModule],
      providers: [ConsumerService],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);
    const container = new Container(graph);
    expect(() => container.validate()).toThrow(DependencyResolutionError);
    expect(() => container.validate()).toThrow(/Export it there/);
  });

  test("detects circular dependencies with exact cycle trace", () => {
    const TOKEN_A = createToken("A");
    const TOKEN_B = createToken("B");

    @Module({
      providers: [
        { provide: TOKEN_A, inject: [TOKEN_B], useFactory: (b: unknown) => b },
        { provide: TOKEN_B, inject: [TOKEN_A], useFactory: (a: unknown) => a },
      ],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);
    const container = new Container(graph);
    expect(() => container.validate()).toThrow(DependencyResolutionError);
    expect(() => container.validate()).toThrow(/Circular dependency detected/);
  });

  test("rejects singleton depending on request-scoped provider (directly and via transient)", () => {
    @Injectable({ scope: "request" })
    class ReqContextSvc {}

    @Injectable({ scope: "transient" })
    class TransientWrapper {
      constructor(public readonly req: ReqContextSvc) {}
    }

    @Injectable({ scope: "singleton" })
    class BadSingleton {
      constructor(public readonly wrap: TransientWrapper) {}
    }

    @Module({
      providers: [ReqContextSvc, TransientWrapper, BadSingleton],
    })
    class BadModule {}

    const graph = new ModuleCompiler().compile(BadModule);
    const container = new Container(graph);
    expect(() => container.validate()).toThrow(ScopeCompatibilityError);
  });

  test("auto-promotes unspecified controller scope to request, but rejects explicit singleton controller", () => {
    @Injectable({ scope: "request" })
    class ReqSvc {}

    @Controller("/auto")
    class AutoCtrl {
      constructor(public readonly req: ReqSvc) {}
      @Get("/")
      index() {}
    }

    @Module({
      providers: [ReqSvc],
      controllers: [AutoCtrl],
    })
    class AutoModule {}

    const autoGraph = new ModuleCompiler().compile(AutoModule);
    const autoContainer = new Container(autoGraph);
    autoContainer.validate();
    expect(autoContainer.getControllerScopes().get("AutoModule::AutoCtrl")).toBe(
      "request",
    );

    @Controller({ path: "/bad", scope: "singleton" })
    class ExplicitSingletonCtrl {
      constructor(public readonly req: ReqSvc) {}
      @Get("/")
      index() {}
    }

    @Module({
      providers: [ReqSvc],
      controllers: [ExplicitSingletonCtrl],
    })
    class BadCtrlModule {}

    const badGraph = new ModuleCompiler().compile(BadCtrlModule);
    const badContainer = new Container(badGraph);
    expect(() => badContainer.validate()).toThrow(ScopeCompatibilityError);
  });

  test("runs lifecycle hooks in creation order on init and reverse order on destroy", async () => {
    const events: string[] = [];

    @Injectable()
    class FirstService
      implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
    {
      onModuleInit() {
        events.push("init:first");
      }
      onModuleDestroy() {
        events.push("destroy:first");
      }
      onApplicationShutdown() {
        events.push("shutdown:first");
      }
    }

    @Injectable()
    class SecondService
      implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
    {
      constructor(public readonly first: FirstService) {}
      onModuleInit() {
        events.push("init:second");
      }
      onModuleDestroy() {
        events.push("destroy:second");
      }
      onApplicationShutdown() {
        events.push("shutdown:second");
      }
    }

    @Module({
      providers: [SecondService, FirstService],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);
    const container = new Container(graph);
    container.validate();
    await container.initSingletons();
    await container.destroy();

    expect(events).toEqual([
      "init:first",
      "init:second",
      "destroy:second",
      "destroy:first",
      "shutdown:second",
      "shutdown:first",
    ]);
  });
});
