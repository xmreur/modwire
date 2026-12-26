import { describe, expect, test } from "bun:test";
import {
  Body,
  Controller,
  createToken,
  Get,
  Header,
  HttpCode,
  Inject,
  Injectable,
  MetadataRegistry,
  Module,
  Optional,
  Param,
  Post,
  Query,
  UseMiddleware,
  type Middleware,
} from "../../src/index.ts";

describe("MetadataRegistry & Decorators", () => {
  test("captures design:paramtypes without reflect-metadata package", () => {
    @Injectable()
    class Repo {}

    @Injectable()
    class Service {
      constructor(public readonly repo: Repo) {}
    }

    const paramTypes = MetadataRegistry.getDesignParamTypes(Service);
    expect(paramTypes).toBeDefined();
    expect(paramTypes?.[0]).toBe(Repo);
  });

  test("records @Inject() and @Optional() metadata on constructor params", () => {
    const DB = createToken<string>("DB");

    @Injectable({ scope: "request" })
    class AuthService {
      constructor(
        @Inject(DB) public readonly db: string,
        @Optional() @Inject("OPTIONAL_KEY") public readonly opt?: string,
      ) {}
    }

    expect(MetadataRegistry.getInjectableMetadata(AuthService)).toEqual({
      scope: "request",
    });
    expect(MetadataRegistry.getInjectTokens(AuthService).get(0)).toBe(DB);
    expect(MetadataRegistry.getInjectTokens(AuthService).get(1)).toBe("OPTIONAL_KEY");
    expect(MetadataRegistry.getOptionalParams(AuthService).has(1)).toBe(true);
    expect(MetadataRegistry.getOptionalParams(AuthService).has(0)).toBe(false);
  });

  test("records controller, route, status, headers, and parameter metadata regardless of decorator order", () => {
    const mw1: Middleware = (_ctx, next) => next();
    const mw2: Middleware = (_ctx, next) => next();

    @UseMiddleware(mw2)
    @Controller({ path: "/items", middleware: [mw1] })
    class ItemsController {
      @HttpCode(201)
      @Header("X-First", "1")
      @Header("X-Second", "2")
      @Post("/")
      create(@Body() _body: unknown, @Query("dry") _dry?: string) {}

      @Get("/:id")
      @HttpCode(200)
      findOne(@Param("id") _id: string) {}
    }

    const ctrlMeta = MetadataRegistry.getControllerMetadata(ItemsController);
    expect(ctrlMeta?.path).toBe("/items");
    expect(ctrlMeta?.middleware).toEqual([mw1, mw2]);

    const routes = MetadataRegistry.getRoutesMetadata(ItemsController);
    expect(routes).toHaveLength(2);

    const createRoute = routes.find((r) => r.handlerName === "create");
    expect(createRoute?.method).toBe("POST");
    expect(createRoute?.statusCode).toBe(201);
    expect(createRoute?.headers).toEqual([
      ["X-First", "1"],
      ["X-Second", "2"],
    ]);

    const createParams = MetadataRegistry.getParamsMetadata(
      ItemsController,
      "create",
    );
    expect(createParams).toEqual([
      { index: 0, kind: "body", key: undefined, schema: undefined },
      { index: 1, kind: "query", key: "dry", schema: undefined },
    ]);

    const findOneRoute = routes.find((r) => r.handlerName === "findOne");
    expect(findOneRoute?.method).toBe("GET");
    expect(findOneRoute?.path).toBe("/:id");
    expect(findOneRoute?.statusCode).toBe(200);
  });

  test("records module metadata", () => {
    @Module({
      prefix: "/api",
      providers: [],
      controllers: [],
      exports: [],
    })
    class ApiModule {}

    const meta = MetadataRegistry.getModuleMetadata(ApiModule);
    expect(meta?.prefix).toBe("/api");
    expect(meta?.imports).toEqual([]);
  });
});
