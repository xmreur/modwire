import path from "node:path";
import type { GeneratedFile } from "./fs-writer.ts";
import type { GeneratedNames } from "./naming.ts";

import type { PackageManager } from "../commands/runtime.ts";

export interface NewProjectTemplateOptions {
  readonly projectName: string;
  readonly modwireDep: string;
  readonly modwireCliDep: string;
  readonly includeDocs: boolean;
  readonly packageManager?: PackageManager;
}

export function renderNewProjectFiles(
  options: NewProjectTemplateOptions,
): GeneratedFile[] {
  const isBun = (options.packageManager ?? "bun") === "bun";

  const pkg = {
    name: options.projectName,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      start: isBun ? "bun run src/main.ts" : "tsx src/main.ts",
      dev: "modwire dev --entry src/main.ts",
      build: "modwire build --entry src/main.ts",
      check: "modwire check --entry src/main.ts",
      openapi: `modwire openapi --entry src/main.ts --out openapi.json --title "${options.projectName}" --version "0.1.0"`,
      test: isBun ? "bun test" : "tsx --test",
    },
    dependencies: {
      modwire: options.modwireDep,
    },
    devDependencies: isBun
      ? {
          "@types/bun": "latest",
          "modwire-cli": options.modwireCliDep,
          typescript: "^7",
        }
      : {
          "@types/node": "^22",
          "modwire-cli": options.modwireCliDep,
          tsx: "^4",
          typescript: "^7",
        },
  };

  const tsconfig = {
    compilerOptions: {
      lib: ["ESNext"],
      target: "ESNext",
      module: "Preserve",
      moduleDetection: "force",
      types: [isBun ? "bun" : "node"],
      moduleResolution: "bundler",
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      noUncheckedIndexedAccess: true,
      noImplicitOverride: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
  };

  const gitignore = `node_modules
dist
.modwire
modwire-env.d.ts
openapi.json
.env
.env.local
`;

  const appModuleTs = `import { Controller, Get, Module } from "modwire";

@Controller("/health")
export class HealthController {
  /**
   * Health check endpoint
   */
  @Get("/")
  health(): { status: "ok"; service: string } {
    return { status: "ok", service: "${options.projectName}" };
  }
}

@Module({
  imports: [],
  controllers: [HealthController],
})
export class AppModule {}
`;

  const docsLine = options.includeDocs ? "\n      docs: true," : "";
  const mainTs = `import { ModwireFactory } from "modwire";
import { AppModule } from "./app.module.ts";

async function bootstrap() {
  const app = await ModwireFactory.create(AppModule, {
    openapi: {
      title: "${options.projectName}",
      version: "0.1.0",${docsLine}
    },
  });

  app.setGlobalPrefix("/api/v1");
  app.enableCors();
  app.enableSecurityHeaders();

  await app.listen(Number(process.env.PORT ?? 3000));
}

bootstrap();
`;

  const appTestTs = isBun
    ? `import { describe, expect, test } from "bun:test";
import { ModwireFactory } from "modwire";
import { AppModule } from "../src/app.module.ts";

describe("${options.projectName}", () => {
  test("GET /api/v1/health returns ok", async () => {
    const app = await ModwireFactory.create(AppModule, { metadata: false });
    app.setGlobalPrefix("/api/v1");

    const res = await app.fetch(new Request("http://localhost/api/v1/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      service: "${options.projectName}",
    });

    await app.close();
  });
});
`
    : `import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ModwireFactory } from "modwire";
import { AppModule } from "../src/app.module.ts";

describe("${options.projectName}", () => {
  test("GET /api/v1/health returns ok", async () => {
    const app = await ModwireFactory.create(AppModule, { metadata: false });
    app.setGlobalPrefix("/api/v1");

    const res = await app.fetch(new Request("http://localhost/api/v1/health"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      status: "ok",
      service: "${options.projectName}",
    });

    await app.close();
  });
});
`;

  const files: GeneratedFile[] = [
    { path: "package.json", content: `${JSON.stringify(pkg, null, 2)}\n` },
    { path: "tsconfig.json", content: `${JSON.stringify(tsconfig, null, 2)}\n` },
    { path: ".gitignore", content: gitignore },
    { path: "src/app.module.ts", content: appModuleTs },
    { path: "src/main.ts", content: mainTs },
    { path: "tests/app.test.ts", content: appTestTs },
  ];

  return files;
}

export function renderModuleFile(names: GeneratedNames): GeneratedFile {
  return {
    path: path.join(names.dirPath, `${names.kebab}.module.ts`),
    content: `import { Module } from "modwire";

@Module({
  imports: [],
  controllers: [],
  providers: [],
  exports: [],
})
export class ${names.pascal}Module {}
`,
  };
}

export function renderControllerFiles(
  names: GeneratedNames,
  includeSpec: boolean,
): GeneratedFile[] {
  const ctrlFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.controller.ts`),
    content: `import { Controller, Get } from "modwire";

@Controller("/${names.kebab}")
export class ${names.pascal}Controller {
  /**
   * List ${names.kebab}
   */
  @Get("/")
  findAll(): { resource: string } {
    return { resource: "${names.kebab}" };
  }
}
`,
  };

  if (!includeSpec) return [ctrlFile];

  const specFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.controller.test.ts`),
    content: `import { describe, expect, test } from "bun:test";
import { App, Module } from "modwire";
import { ${names.pascal}Controller } from "./${names.kebab}.controller.ts";

describe("${names.pascal}Controller", () => {
  test("GET /${names.kebab} responds 200", async () => {
    @Module({ controllers: [${names.pascal}Controller] })
    class TestModule {}

    const app = new App({ module: TestModule });
    await app.init();

    const res = await app.fetch(new Request("http://localhost/${names.kebab}"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ resource: "${names.kebab}" });

    await app.close();
  });
});
`,
  };

  return [ctrlFile, specFile];
}

export function renderProviderFiles(
  names: GeneratedNames,
  scope: "singleton" | "request" | "transient",
  includeSpec: boolean,
): GeneratedFile[] {
  const scopeArg = scope === "singleton" ? "" : `{ scope: "${scope}" }`;
  const svcFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.service.ts`),
    content: `import { Injectable } from "modwire";

@Injectable(${scopeArg})
export class ${names.pascal}Service {
  getName(): string {
    return "${names.pascal}Service";
  }
}
`,
  };

  if (!includeSpec) return [svcFile];

  const specFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.service.test.ts`),
    content: `import { describe, expect, test } from "bun:test";
import { ${names.pascal}Service } from "./${names.kebab}.service.ts";

describe("${names.pascal}Service", () => {
  test("instantiates cleanly", () => {
    const service = new ${names.pascal}Service();
    expect(service.getName()).toBe("${names.pascal}Service");
  });
});
`,
  };

  return [svcFile, specFile];
}

export function renderMiddlewareFile(
  names: GeneratedNames,
  options: { asClass?: boolean; scope?: "singleton" | "request" | "transient" } = {},
): GeneratedFile {
  if (options.asClass) {
    const scopeArg =
      !options.scope || options.scope === "singleton"
        ? ""
        : `{ scope: "${options.scope}" }`;
    return {
      path: path.join(names.dirPath, `${names.kebab}.middleware.ts`),
      content: `import {
  Injectable,
  type ModwireMiddleware,
  type NextFunction,
  type RequestContext,
} from "modwire";

@Injectable(${scopeArg})
export class ${names.pascal}Middleware implements ModwireMiddleware {
  async use(ctx: RequestContext, next: NextFunction): Promise<Response> {
    return next();
  }
}
`,
    };
  }

  return {
    path: path.join(names.dirPath, `${names.kebab}.middleware.ts`),
    content: `import type { Middleware } from "modwire";

export const ${names.camel}Middleware: Middleware = async (ctx, next) => {
  // Run logic before the route handler (e.g. auth, ctx.set(...))
  return next();
};
`,
  };
}

export function renderResourceFiles(
  names: GeneratedNames,
  includeSpec: boolean,
  includeCrud = true,
): GeneratedFile[] {
  const entity = names.singularPascal;
  const routePath = names.kebab;

  if (!includeCrud) {
    const serviceFile: GeneratedFile = {
      path: path.join(names.dirPath, `${names.kebab}.service.ts`),
      content: `import { Injectable } from "modwire";

@Injectable()
export class ${names.pascal}Service {}
`,
    };

    const controllerFile: GeneratedFile = {
      path: path.join(names.dirPath, `${names.kebab}.controller.ts`),
      content: `import { Controller } from "modwire";
import { ${names.pascal}Service } from "./${names.kebab}.service.ts";

@Controller("/")
export class ${names.pascal}Controller {
  constructor(private readonly ${names.camel}: ${names.pascal}Service) {}
}
`,
    };

    const moduleFile: GeneratedFile = {
      path: path.join(names.dirPath, `${names.kebab}.module.ts`),
      content: `import { Module } from "modwire";
import { ${names.pascal}Controller } from "./${names.kebab}.controller.ts";
import { ${names.pascal}Service } from "./${names.kebab}.service.ts";

@Module({
  prefix: "/${routePath}",
  controllers: [${names.pascal}Controller],
  providers: [${names.pascal}Service],
  exports: [${names.pascal}Service],
})
export class ${names.pascal}Module {}
`,
    };

    const files: GeneratedFile[] = [serviceFile, controllerFile, moduleFile];
    if (includeSpec) {
      files.push({
        path: path.join(names.dirPath, `${names.kebab}.test.ts`),
        content: `import { describe, expect, test } from "bun:test";
import { App } from "modwire";
import { ${names.pascal}Module } from "./${names.kebab}.module.ts";
import { ${names.pascal}Service } from "./${names.kebab}.service.ts";

describe("${names.pascal}Module", () => {
  test("initializes cleanly", async () => {
    const app = new App({ module: ${names.pascal}Module });
    await app.init();

    const service = app.get(${names.pascal}Service, ${names.pascal}Module);
    expect(service).toBeInstanceOf(${names.pascal}Service);

    await app.close();
  });
});
`,
      });
    }
    return files;
  }

  const typesFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.types.ts`),
    content: `import { createJsonSchemaValidator } from "modwire";

export interface ${entity} {
  id: string;
  name: string;
  createdAt: string;
}

export interface Create${entity}Dto {
  name: string;
}

export interface Update${entity}Dto {
  name?: string;
}

export const create${entity}Schema = createJsonSchemaValidator<Create${entity}Dto>({
  type: "object",
  properties: {
    name: { type: "string" },
  },
  required: ["name"],
});
`,
  };

  const serviceFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.service.ts`),
    content: `import { Injectable, NotFoundError } from "modwire";
import type {
  Create${entity}Dto,
  ${entity},
  Update${entity}Dto,
} from "./${names.kebab}.types.ts";

@Injectable()
export class ${names.pascal}Service {
  private readonly items = new Map<string, ${entity}>();
  private seq = 0;

  findAll(): ${entity}[] {
    return [...this.items.values()];
  }

  findOne(id: string): ${entity} {
    const item = this.items.get(id);
    if (!item) {
      throw new NotFoundError(\`${entity} "\${id}" not found\`);
    }
    return item;
  }

  create(dto: Create${entity}Dto): ${entity} {
    const id = String(++this.seq);
    const item: ${entity} = {
      id,
      name: dto.name,
      createdAt: new Date().toISOString(),
    };
    this.items.set(id, item);
    return item;
  }

  update(id: string, dto: Update${entity}Dto): ${entity} {
    const existing = this.findOne(id);
    const updated: ${entity} = {
      ...existing,
      name: dto.name ?? existing.name,
    };
    this.items.set(id, updated);
    return updated;
  }

  remove(id: string): void {
    this.findOne(id);
    this.items.delete(id);
  }
}
`,
  };

  const controllerFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.controller.ts`),
    content: `import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
} from "modwire";
import { ${names.pascal}Service } from "./${names.kebab}.service.ts";
import {
  create${entity}Schema,
  type Create${entity}Dto,
  type ${entity},
  type Update${entity}Dto,
} from "./${names.kebab}.types.ts";

@Controller("/")
export class ${names.pascal}Controller {
  constructor(private readonly ${names.camel}: ${names.pascal}Service) {}

  /**
   * List all ${routePath}
   */
  @Get("/")
  findAll(): ${entity}[] {
    return this.${names.camel}.findAll();
  }

  /**
   * Get a single ${names.singularKebab} by ID
   */
  @Get("/:id")
  findOne(@Param("id") id: string): ${entity} {
    return this.${names.camel}.findOne(id);
  }

  /**
   * Create a new ${names.singularKebab}
   */
  @Post("/")
  @HttpCode(201)
  create(@Body(create${entity}Schema) body: Create${entity}Dto): ${entity} {
    return this.${names.camel}.create(body);
  }

  /**
   * Update a ${names.singularKebab} by ID
   */
  @Patch("/:id")
  update(
    @Param("id") id: string,
    @Body() body: Update${entity}Dto,
  ): ${entity} {
    return this.${names.camel}.update(id, body);
  }

  /**
   * Delete a ${names.singularKebab} by ID
   */
  @Delete("/:id")
  remove(@Param("id") id: string): void {
    this.${names.camel}.remove(id);
  }
}
`,
  };

  const moduleFile: GeneratedFile = {
    path: path.join(names.dirPath, `${names.kebab}.module.ts`),
    content: `import { Module } from "modwire";
import { ${names.pascal}Controller } from "./${names.kebab}.controller.ts";
import { ${names.pascal}Service } from "./${names.kebab}.service.ts";

@Module({
  prefix: "/${routePath}",
  controllers: [${names.pascal}Controller],
  providers: [${names.pascal}Service],
  exports: [${names.pascal}Service],
})
export class ${names.pascal}Module {}
`,
  };

  const files: GeneratedFile[] = [
    typesFile,
    serviceFile,
    controllerFile,
    moduleFile,
  ];

  if (includeSpec) {
    files.push({
      path: path.join(names.dirPath, `${names.kebab}.test.ts`),
      content: `import { describe, expect, test } from "bun:test";
import { App } from "modwire";
import { ${names.pascal}Module } from "./${names.kebab}.module.ts";

describe("${names.pascal}Module", () => {
  test("CRUD endpoints work end-to-end", async () => {
    const app = new App({ module: ${names.pascal}Module });
    await app.init();

    const createRes = await app.fetch(
      new Request("http://localhost/${routePath}", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "First ${entity}" }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; name: string };
    expect(created.name).toBe("First ${entity}");

    const listRes = await app.fetch(new Request("http://localhost/${routePath}"));
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toHaveLength(1);

    const patchRes = await app.fetch(
      new Request(\`http://localhost/${routePath}/\${created.id}\`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Updated ${entity}" }),
      }),
    );
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json() as { name: string }).name).toBe("Updated ${entity}");

    const delRes = await app.fetch(
      new Request(\`http://localhost/${routePath}/\${created.id}\`, {
        method: "DELETE",
      }),
    );
    expect(delRes.status).toBe(204);

    const missingRes = await app.fetch(
      new Request(\`http://localhost/${routePath}/\${created.id}\`),
    );
    expect(missingRes.status).toBe(404);

    await app.close();
  });
});
`,
    });
  }

  return files;
}
