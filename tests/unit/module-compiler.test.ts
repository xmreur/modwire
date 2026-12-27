import { describe, expect, test } from "bun:test";
import {
  Controller,
  Get,
  Injectable,
  Module,
  ModuleCompilationError,
  type Middleware,
} from "../../src/index.ts";
import { ModuleCompiler } from "../../src/modules/compiler.ts";

describe("ModuleCompiler", () => {
  test("compiles module graph, cascades prefixes and middleware, deduplicates diamond imports", () => {
    const appMw: Middleware = (_c, next) => next();
    const apiMw: Middleware = (_c, next) => next();
    const usersMw: Middleware = (_c, next) => next();

    @Injectable()
    class SharedService {}

    @Module({
      providers: [SharedService],
      exports: [SharedService],
    })
    class SharedModule {}

    @Controller("/users")
    class UsersController {
      @Get("/")
      list() {}
    }

    @Module({
      imports: [SharedModule],
      controllers: [UsersController],
      middleware: [usersMw],
    })
    class UsersModule {}

    @Module({
      imports: [SharedModule, UsersModule],
      prefix: "/api/v1",
      middleware: [apiMw],
    })
    class ApiModule {}

    @Module({
      imports: [ApiModule],
      middleware: [appMw],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);

    expect(graph.modules.size).toBe(4);
    expect(graph.mountedControllers).toHaveLength(1);
    expect(graph.mountedControllers[0]?.fullPrefix).toBe("/api/v1");
    expect(
      graph.mountedControllers[0]?.middleware.map((m) => m.input),
    ).toEqual([appMw, apiMw, usersMw]);

    // SharedService is visible to UsersModule with SharedModule as owner
    const usersMod = graph.modules.get(UsersModule)!;
    const sharedEntry = usersMod.visibleProviders.get(SharedService);
    expect(sharedEntry?.ownerModule).toBe(SharedModule);
  });

  test("supports re-exporting an imported module", () => {
    @Injectable()
    class CoreService {}

    @Module({
      providers: [CoreService],
      exports: [CoreService],
    })
    class CoreModule {}

    @Module({
      imports: [CoreModule],
      exports: [CoreModule],
    })
    class FacadeModule {}

    @Module({
      imports: [FacadeModule],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);
    const appMod = graph.modules.get(AppModule)!;
    expect(appMod.visibleProviders.get(CoreService)?.ownerModule).toBe(CoreModule);
  });

  test("detects circular module imports with exact cycle trace", () => {
    @Module({})
    class ModuleA {}

    @Module({ imports: [ModuleA] })
    class ModuleB {}

    // Mutate ModuleA metadata to create cycle ModuleA -> ModuleB -> ModuleA
    Module({ imports: [ModuleB] })(ModuleA);

    expect(() => new ModuleCompiler().compile(ModuleA)).toThrow(
      ModuleCompilationError,
    );
    expect(() => new ModuleCompiler().compile(ModuleA)).toThrow(
      /ModuleA -> ModuleB -> ModuleA/,
    );
  });

  test("rejects undecorated modules and controllers", () => {
    class PlainClass {}

    expect(() => new ModuleCompiler().compile(PlainClass)).toThrow(
      ModuleCompilationError,
    );

    @Module({ controllers: [PlainClass] })
    class BadAppModule {}

    expect(() => new ModuleCompiler().compile(BadAppModule)).toThrow(
      /not decorated with @Controller/,
    );
  });

  test("rejects exporting a token not declared or imported", () => {
    @Injectable()
    class GhostService {}

    @Module({
      exports: [GhostService],
    })
    class BadExportModule {}

    expect(() => new ModuleCompiler().compile(BadExportModule)).toThrow(
      ModuleCompilationError,
    );
  });

  test("propagates @Module({ global: true }) exports with own-provider and direct-import precedence", () => {
    @Injectable()
    class GlobalSvc {}

    @Module({
      global: true,
      providers: [GlobalSvc],
      exports: [GlobalSvc],
    })
    class GlobalMod {}

    @Module({
      providers: [GlobalSvc],
      exports: [GlobalSvc],
    })
    class LocalOverrideMod {}

    @Module({})
    class ConsumerA {}

    @Module({
      imports: [LocalOverrideMod],
    })
    class ConsumerWithDirectImport {}

    @Module({
      providers: [GlobalSvc],
    })
    class ConsumerWithOwnProvider {}

    @Module({
      imports: [
        GlobalMod,
        ConsumerA,
        ConsumerWithDirectImport,
        ConsumerWithOwnProvider,
      ],
    })
    class AppModule {}

    const graph = new ModuleCompiler().compile(AppModule);

    expect(
      graph.modules.get(ConsumerA)!.visibleProviders.get(GlobalSvc)?.ownerModule,
    ).toBe(GlobalMod);
    expect(
      graph.modules
        .get(ConsumerWithDirectImport)!
        .visibleProviders.get(GlobalSvc)?.ownerModule,
    ).toBe(LocalOverrideMod);
    expect(
      graph.modules
        .get(ConsumerWithOwnProvider)!
        .visibleProviders.get(GlobalSvc)?.ownerModule,
    ).toBe(ConsumerWithOwnProvider);
  });

  test("rejects ambiguous provider tokens exported by two global modules", () => {
    @Injectable()
    class SharedToken {}

    @Module({
      global: true,
      providers: [SharedToken],
      exports: [SharedToken],
    })
    class GlobalOne {}

    @Module({
      global: true,
      providers: [SharedToken],
      exports: [SharedToken],
    })
    class GlobalTwo {}

    @Module({ imports: [GlobalOne] })
    class BranchA {}

    @Module({ imports: [GlobalTwo] })
    class BranchB {}

    @Module({
      imports: [BranchA, BranchB],
    })
    class AppModule {}

    expect(() => new ModuleCompiler().compile(AppModule)).toThrow(
      /Ambiguous global provider token/,
    );
  });
});
