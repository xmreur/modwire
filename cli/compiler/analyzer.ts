import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  API,
  DiagnosticCategory,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  SymbolFlags,
  TypeFlags,
  type Checker,
  type Diagnostic,
  type Program,
  type Project,
  type Snapshot,
  type SyntheticProjectId,
  type Type,
  type TypeReference,
} from "typescript/async";
import {
  SyntaxKind,
  type CallExpression,
  type ClassDeclaration,
  type Decorator,
  type Expression,
  type MethodDeclaration,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type SourceFile,
} from "typescript/ast";
import {
  isArrayLiteralExpression,
  isArrowFunction,
  isBinaryExpression,
  isCallExpression,
  isClassDeclaration,
  isDecorator,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isStringLiteral,
  isThrowStatement,
  isTypeReferenceNode,
  isVariableDeclaration,
} from "typescript/ast/is";
import type {
  AnalyzerDiagnostic,
  ExtractedAppMetadata,
  ExtractedBodyMetadata,
  ExtractedErrorHint,
  ExtractedParamMetadata,
  ExtractedResponseMetadata,
  ExtractedRouteMetadata,
  HttpMethod,
  JsonSchema,
  OpenApiSecurityScheme,
} from "modwire";
import { TypeToSchemaConverter } from "./type-converter.ts";
import {
  extractLiteralDefault,
  extractStandardSchemaConstraints,
  mergeSchemaConstraints,
} from "./schema-extractor.ts";

// Kept local so `modwire-cli` stays compatible with any `modwire@0.1.x` runtime version
// without failing ESM linking on newer named exports.
const PROTECTED_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "request",
  "method",
  "ip",
  "params",
  "config",
  "state",
  "url",
  "query",
  "headers",
  "cookies",
  "body",
  "bodyStream",
  "getQuery",
  "queryObject",
  "getOrCreateRequestContainer",
  "getRequestContainer",
  "resolve",
  "set",
  "get",
  "status",
  "getStatusCode",
  "setHeader",
  "appendHeader",
  "setCookie",
  "getResponseHeaders",
  "json",
  "text",
  "empty",
  "sse",
  "container",
  "ownerModule",
  "maxBodyBytes",
  "requestContainer",
  "createRequestContainer",
  "_url",
  "_cookies",
  "_bodyParsed",
  "_bodyValue",
  "_statusCode",
  "_responseHeaders",
  "__proto__",
  "constructor",
  "prototype",
]);

function normalizePath(...parts: readonly (string | undefined)[]): string {
  const segments: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    for (const seg of part.split("/")) {
      if (seg.length > 0) segments.push(seg);
    }
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

const HTTP_DECORATOR_MAP: Record<string, HttpMethod> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Options: "OPTIONS",
  Head: "HEAD",
};

const KNOWN_HTTP_ERRORS: Record<string, { status: number; code: string }> = {
  BadRequestError: { status: 400, code: "BAD_REQUEST" },
  UnauthorizedError: { status: 401, code: "UNAUTHORIZED" },
  ForbiddenError: { status: 403, code: "FORBIDDEN" },
  NotFoundError: { status: 404, code: "NOT_FOUND" },
  MethodNotAllowedError: { status: 405, code: "METHOD_NOT_ALLOWED" },
  ConflictError: { status: 409, code: "CONFLICT" },
  PayloadTooLargeError: { status: 413, code: "PAYLOAD_TOO_LARGE" },
  UnsupportedMediaTypeError: { status: 415, code: "UNSUPPORTED_MEDIA_TYPE" },
  UnprocessableEntityError: { status: 422, code: "UNPROCESSABLE_ENTITY" },
  TooManyRequestsError: { status: 429, code: "TOO_MANY_REQUESTS" },
  InternalServerError: { status: 500, code: "INTERNAL_SERVER_ERROR" },
};

export interface AnalyzeOptions {
  readonly cwd?: string;
  readonly tsconfigPath?: string;
  readonly rootFiles?: readonly string[];
  readonly rootModuleName?: string;
  readonly includeTypeCheckDiagnostics?: boolean;
  /**
   * Retain and incrementally update a TypeScript 7 `Snapshot` across repeated
   * `analyze()` calls (used by `modwire dev` watch mode).
   */
  readonly incremental?: boolean;
  /**
   * Absolute or cwd-relative file paths that changed since the last incremental pass.
   */
  readonly changedFiles?: readonly string[];
}

interface ParsedModuleInfo {
  readonly name: string;
  readonly file: string;
  readonly prefix?: string;
  readonly imports: string[];
  readonly controllers: string[];
  readonly middleware: readonly Expression[];
}

interface ParsedControllerInfo {
  readonly name: string;
  readonly file: string;
  readonly path: string;
  readonly node: ClassDeclaration;
  readonly sourceFile: SourceFile;
  readonly middleware: readonly Expression[];
  readonly skipRateLimit?: boolean;
}

function getDecorators(node: Node): readonly Decorator[] {
  const mods = (node as { modifiers?: readonly Node[] }).modifiers;
  if (!mods) return [];
  return mods.filter(isDecorator);
}

function getDecoratorCall(
  decorator: Decorator,
): { name: string; call: CallExpression } | null {
  if (!isCallExpression(decorator.expression)) return null;
  const expr = decorator.expression.expression;
  if (!isIdentifier(expr)) return null;
  return { name: expr.text, call: decorator.expression };
}

function getStringLiteralValue(expr: Expression | undefined): string | undefined {
  if (!expr) return undefined;
  if (isStringLiteral(expr) || isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return undefined;
}

function getObjectProperty(
  obj: ObjectLiteralExpression,
  propName: string,
): Expression | undefined {
  for (const prop of obj.properties) {
    if (!isPropertyAssignment(prop)) continue;
    const name = prop.name;
    if (isIdentifier(name) && name.text === propName) {
      return prop.initializer;
    }
    if (isStringLiteral(name) && name.text === propName) {
      return prop.initializer;
    }
  }
  return undefined;
}

function extractIdentifierArray(expr: Expression | undefined): string[] {
  if (!expr || !isArrayLiteralExpression(expr)) return [];
  const names: string[] = [];
  for (const el of expr.elements) {
    if (isIdentifier(el)) {
      names.push(el.text);
    }
  }
  return names;
}

function extractExpressionArray(expr: Expression | undefined): Expression[] {
  if (!expr || !isArrayLiteralExpression(expr)) return [];
  return [...expr.elements];
}

function extractStringLiteralArray(
  expr: Expression | undefined,
): string[] | undefined {
  if (!expr || !isArrayLiteralExpression(expr)) return undefined;
  const result: string[] = [];
  for (const el of expr.elements) {
    const val = getStringLiteralValue(el);
    if (val !== undefined) {
      result.push(val);
    }
  }
  return result;
}

function evaluateNumericExpression(expr: Expression | undefined): number | undefined {
  if (!expr) return undefined;
  if (isNumericLiteral(expr)) {
    return Number(expr.text);
  }
  if (isIdentifier(expr) && expr.text === "Infinity") {
    return Infinity;
  }
  if (expr.kind === SyntaxKind.ParenthesizedExpression) {
    return evaluateNumericExpression(
      (expr as unknown as { expression: Expression }).expression,
    );
  }
  if (isBinaryExpression(expr)) {
    const left = evaluateNumericExpression(expr.left);
    const right = evaluateNumericExpression(expr.right);
    if (left === undefined || right === undefined) return undefined;
    switch (expr.operatorToken.kind) {
      case SyntaxKind.PlusToken:
        return left + right;
      case SyntaxKind.MinusToken:
        return left - right;
      case SyntaxKind.AsteriskToken:
        return left * right;
      case SyntaxKind.SlashToken:
        return right === 0 ? undefined : left / right;
      default:
        return undefined;
    }
  }
  return undefined;
}

interface ExtractedUploadField {
  readonly field: string;
  readonly multiple: boolean;
  readonly required: boolean;
  readonly maxSize?: number;
  readonly maxTotalSize?: number;
  readonly minCount?: number;
  readonly maxCount?: number;
  readonly allowedMimeTypes?: readonly string[];
}

function walkNodes(node: Node, visit: (n: Node) => void): void {
  visit(node);
  node.forEachChild((child) => {
    walkNodes(child, visit);
  });
}

function isVoidOrUndefinedType(flags: TypeFlags): boolean {
  return Boolean(flags & (TypeFlags.Void | TypeFlags.Undefined | TypeFlags.Never));
}

export class ProjectAnalyzer {
  private api: API | undefined;
  private apiCwd: string | undefined;
  private snapshot: Snapshot | undefined;
  private snapshotProgramId: SyntheticProjectId | undefined;

  private getApi(cwd: string): API {
    if (!this.api || this.apiCwd !== cwd) {
      if (this.snapshot) {
        void this.snapshot.dispose();
        this.snapshot = undefined;
        this.snapshotProgramId = undefined;
      }
      if (this.api) {
        void this.api.close();
      }
      this.api = new API({ cwd });
      this.apiCwd = cwd;
    }
    return this.api;
  }

  async close(): Promise<void> {
    const snapshot = this.snapshot;
    this.snapshot = undefined;
    this.snapshotProgramId = undefined;
    if (snapshot) {
      try {
        await snapshot.dispose();
      } catch {
        // Ignore already-closed JSON-RPC connection (e.g. during SIGINT shutdown)
      }
    }
    const api = this.api;
    this.api = undefined;
    this.apiCwd = undefined;
    if (api) {
      try {
        await api.close();
      } catch {
        // Ignore already-closed JSON-RPC connection (e.g. during SIGINT shutdown)
      }
    }
  }

  async analyze(options: AnalyzeOptions = {}): Promise<ExtractedAppMetadata> {
    const cwd = path.resolve(options.cwd ?? process.cwd());
    const api = this.getApi(cwd);

    let program: Program;
    let ownsProgram = false;

    if (options.incremental) {
      program = await this.acquireIncrementalProgram(api, cwd, options);
    } else {
      api.clearSourceFileCache();
      program = await this.createProgram(api, cwd, options);
      ownsProgram = true;
    }
    const project: Project = program.getProject();
    const checker: Checker = project.checker;
    const converter = new TypeToSchemaConverter(checker);
    const diagnostics: AnalyzerDiagnostic[] = [];

    if (options.includeTypeCheckDiagnostics) {
      const tsDiags = [
        ...(await program.getSyntacticDiagnostics()),
        ...(await program.getSemanticDiagnostics()),
      ];
      for (const d of tsDiags) {
        diagnostics.push(this.convertTsDiagnostic(d));
      }
    }

    const fileNames = await program.getSourceFileNames();
    const modules = new Map<string, ParsedModuleInfo>();
    const controllers = new Map<string, ParsedControllerInfo>();
    const entryFileSet = new Set(
      (options.rootFiles ?? []).map((f) => path.resolve(cwd, f)),
    );
    const hasExplicitEntries = entryFileSet.size > 0;
    const perFileGlobalPrefix = new Map<string, string>();
    const perFileAppMiddleware = new Map<string, Expression[]>();
    const bootstrappedModules = new Map<string, string[]>(); // fileName -> root module names
    const userFiles: SourceFile[] = [];

    for (const fileName of fileNames) {
      if (fileName.endsWith(".d.ts") || fileName.includes("node_modules")) {
        continue;
      }
      const sourceFile = await program.getSourceFile(fileName);
      if (!sourceFile) continue;
      if (
        (await program.isSourceFileDefaultLibrary(sourceFile)) ||
        (await program.isSourceFileFromExternalLibrary(sourceFile))
      ) {
        continue;
      }
      userFiles.push(sourceFile);

      const resolvedFileName = path.resolve(fileName);
      walkNodes(sourceFile, (node) => {
        if (isCallExpression(node)) {
          if (
            isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "setGlobalPrefix"
          ) {
            const p = getStringLiteralValue(node.arguments[0]);
            if (p && !perFileGlobalPrefix.has(resolvedFileName)) {
              perFileGlobalPrefix.set(resolvedFileName, p);
            }
          }
          // Detect app.use(...middleware)
          if (
            isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "use" &&
            node.arguments.length > 0
          ) {
            const list = perFileAppMiddleware.get(resolvedFileName) ?? [];
            list.push(...node.arguments);
            perFileAppMiddleware.set(resolvedFileName, list);
          }
          // Detect app.enableRateLimit(...)
          if (
            isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "enableRateLimit"
          ) {
            const list = perFileAppMiddleware.get(resolvedFileName) ?? [];
            list.push(node);
            perFileAppMiddleware.set(resolvedFileName, list);
          }
          // Detect ModwireFactory.create(AppModule) / App.create(AppModule)
          if (
            isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "create" &&
            isIdentifier(node.expression.expression) &&
            (node.expression.expression.text === "ModwireFactory" ||
              node.expression.expression.text === "App")
          ) {
            const modArg = node.arguments[0];
            if (modArg && isIdentifier(modArg)) {
              const list = bootstrappedModules.get(resolvedFileName) ?? [];
              list.push(modArg.text);
              bootstrappedModules.set(resolvedFileName, list);
            }
            const optsArg = node.arguments[1];
            if (optsArg && isObjectLiteralExpression(optsArg)) {
              const p = getStringLiteralValue(
                getObjectProperty(optsArg, "prefix"),
              );
              if (p && !perFileGlobalPrefix.has(resolvedFileName)) {
                perFileGlobalPrefix.set(resolvedFileName, p);
              }
              const mw = extractExpressionArray(
                getObjectProperty(optsArg, "middleware"),
              );
              if (mw.length > 0) {
                const list = perFileAppMiddleware.get(resolvedFileName) ?? [];
                list.push(...mw);
                perFileAppMiddleware.set(resolvedFileName, list);
              }
            }
          }
        } else if (
          isNewExpression(node) &&
          isIdentifier(node.expression) &&
          node.expression.text === "App" &&
          node.arguments?.[0] &&
          isObjectLiteralExpression(node.arguments[0])
        ) {
          const modProp = getObjectProperty(node.arguments[0], "module");
          if (modProp && isIdentifier(modProp)) {
            const list = bootstrappedModules.get(resolvedFileName) ?? [];
            list.push(modProp.text);
            bootstrappedModules.set(resolvedFileName, list);
          }
          const prefixProp = getStringLiteralValue(
            getObjectProperty(node.arguments[0], "prefix"),
          );
          if (prefixProp && !perFileGlobalPrefix.has(resolvedFileName)) {
            perFileGlobalPrefix.set(resolvedFileName, prefixProp);
          }
          const mw = extractExpressionArray(
            getObjectProperty(node.arguments[0], "middleware"),
          );
          if (mw.length > 0) {
            const list = perFileAppMiddleware.get(resolvedFileName) ?? [];
            list.push(...mw);
            perFileAppMiddleware.set(resolvedFileName, list);
          }
        }
      });

      for (const stmt of sourceFile.statements) {
        if (!isClassDeclaration(stmt) || !stmt.name) continue;
        const className = stmt.name.text;
        const decorators = getDecorators(stmt);

        let ctrlInfo:
          | {
              path: string;
              middleware: Expression[];
            }
          | undefined;
        const useMiddlewareExprs: Expression[] = [];
        let ctrlSkipRateLimit: boolean | undefined;

        for (const dec of decorators) {
          const info = getDecoratorCall(dec);
          if (!info) continue;

          if (info.name === "Module") {
            const arg = info.call.arguments[0];
            let prefix: string | undefined;
            let imports: string[] = [];
            let modControllers: string[] = [];
            let middleware: Expression[] = [];

            if (arg && isObjectLiteralExpression(arg)) {
              prefix = getStringLiteralValue(getObjectProperty(arg, "prefix"));
              imports = extractIdentifierArray(getObjectProperty(arg, "imports"));
              modControllers = extractIdentifierArray(
                getObjectProperty(arg, "controllers"),
              );
              middleware = extractExpressionArray(
                getObjectProperty(arg, "middleware"),
              );
            }

            modules.set(className, {
              name: className,
              file: fileName,
              prefix,
              imports,
              controllers: modControllers,
              middleware,
            });
          } else if (info.name === "Controller") {
            const arg = info.call.arguments[0];
            let ctrlPath = "/";
            let middleware: Expression[] = [];
            if (arg) {
              const str = getStringLiteralValue(arg);
              if (str !== undefined) {
                ctrlPath = str;
              } else if (isObjectLiteralExpression(arg)) {
                ctrlPath =
                  getStringLiteralValue(getObjectProperty(arg, "path")) ?? "/";
                middleware = extractExpressionArray(
                  getObjectProperty(arg, "middleware"),
                );
              }
            }
            ctrlInfo = { path: ctrlPath, middleware };
          } else if (info.name === "UseMiddleware") {
            useMiddlewareExprs.push(...info.call.arguments);
          } else if (info.name === "SkipRateLimit") {
            const firstArg = info.call.arguments[0];
            ctrlSkipRateLimit = firstArg?.kind !== SyntaxKind.FalseKeyword;
          }
        }

        if (ctrlInfo) {
          controllers.set(className, {
            name: className,
            file: fileName,
            path: ctrlInfo.path,
            node: stmt,
            sourceFile,
            middleware: [...ctrlInfo.middleware, ...useMiddlewareExprs],
            skipRateLimit: ctrlSkipRateLimit,
          });
        }
      }
    }

    // Determine root module(s) for prefix cascading
    const importedSet = new Set<string>();
    for (const mod of modules.values()) {
      for (const imp of mod.imports) {
        importedSet.add(imp);
      }
    }

    const rootModules: Array<{
      mod: ParsedModuleInfo;
      globalPrefix: string;
      appMiddleware: readonly Expression[];
    }> = [];
    if (options.rootModuleName) {
      const explicit = modules.get(options.rootModuleName);
      if (explicit) {
        const entryPrefix =
          [...entryFileSet]
            .map((f) => perFileGlobalPrefix.get(f))
            .find((p): p is string => Boolean(p)) ??
          perFileGlobalPrefix.get(path.resolve(explicit.file)) ??
          "";
        const entryMiddleware =
          [...entryFileSet].flatMap((f) => perFileAppMiddleware.get(f) ?? []);
        rootModules.push({
          mod: explicit,
          globalPrefix: entryPrefix,
          appMiddleware:
            entryMiddleware.length > 0
              ? entryMiddleware
              : (perFileAppMiddleware.get(path.resolve(explicit.file)) ?? []),
        });
      }
    } else if (hasExplicitEntries) {
      // 1. Prefer modules explicitly bootstrapped in the entry file(s)
      const seenRoots = new Set<string>();
      for (const entryPath of entryFileSet) {
        const entryPrefix = perFileGlobalPrefix.get(entryPath) ?? "";
        const entryMiddleware = perFileAppMiddleware.get(entryPath) ?? [];
        const entryBoots = bootstrappedModules.get(entryPath) ?? [];
        for (const modName of entryBoots) {
          const mod = modules.get(modName);
          if (mod && !seenRoots.has(mod.name)) {
            seenRoots.add(mod.name);
            rootModules.push({
              mod,
              globalPrefix: entryPrefix,
              appMiddleware: entryMiddleware,
            });
          }
        }
      }
      // 2. Fallback: non-imported modules declared directly in the entry file(s)
      if (rootModules.length === 0) {
        for (const mod of modules.values()) {
          const resolvedModFile = path.resolve(mod.file);
          if (entryFileSet.has(resolvedModFile) && !importedSet.has(mod.name)) {
            rootModules.push({
              mod,
              globalPrefix: perFileGlobalPrefix.get(resolvedModFile) ?? "",
              appMiddleware: perFileAppMiddleware.get(resolvedModFile) ?? [],
            });
          }
        }
      }
      // 3. Final fallback: non-imported modules in the program (scoped to entry prefix/middleware only)
      if (rootModules.length === 0) {
        const entryPrefix =
          [...entryFileSet]
            .map((f) => perFileGlobalPrefix.get(f))
            .find((p): p is string => Boolean(p)) ?? "";
        const entryMiddleware = [...entryFileSet].flatMap(
          (f) => perFileAppMiddleware.get(f) ?? [],
        );
        for (const mod of modules.values()) {
          if (!importedSet.has(mod.name)) {
            rootModules.push({
              mod,
              globalPrefix: entryPrefix,
              appMiddleware: entryMiddleware,
            });
          }
        }
      }
    } else {
      // No explicit entry file: apply each root module's own file prefix/middleware only (never bleed across apps)
      for (const mod of modules.values()) {
        if (!importedSet.has(mod.name)) {
          const resolvedModFile = path.resolve(mod.file);
          rootModules.push({
            mod,
            globalPrefix: perFileGlobalPrefix.get(resolvedModFile) ?? "",
            appMiddleware: perFileAppMiddleware.get(resolvedModFile) ?? [],
          });
        }
      }
    }

    const routes: ExtractedRouteMetadata[] = [];
    const securitySchemes: Record<string, OpenApiSecurityScheme> = {};
    const visitedMounts = new Set<string>();

    const walkModule = async (
      mod: ParsedModuleInfo,
      inheritedPrefix: string,
      inheritedMiddleware: readonly Expression[],
      stack: Set<string>,
    ): Promise<void> => {
      if (stack.has(mod.name)) return;
      stack.add(mod.name);

      const currentPrefix = mod.prefix
        ? normalizePath(inheritedPrefix, mod.prefix)
        : inheritedPrefix;
      const currentMiddleware =
        mod.middleware.length > 0
          ? [...inheritedMiddleware, ...mod.middleware]
          : inheritedMiddleware;

      for (const ctrlName of mod.controllers) {
        const ctrl = controllers.get(ctrlName);
        if (!ctrl) continue;
        const mountKey = `${mod.name}::${ctrl.name}::${currentPrefix}`;
        if (visitedMounts.has(mountKey)) continue;
        visitedMounts.add(mountKey);

        const extracted = await this.extractControllerRoutes(
          ctrl,
          mod.name,
          currentPrefix,
          currentMiddleware,
          checker,
          converter,
          securitySchemes,
        );
        routes.push(...extracted);
      }

      for (const impName of mod.imports) {
        const impMod = modules.get(impName);
        if (impMod) {
          await walkModule(impMod, currentPrefix, currentMiddleware, stack);
        }
      }

      stack.delete(mod.name);
    };

    for (const { mod, globalPrefix, appMiddleware } of rootModules) {
      const initialPrefix = globalPrefix ? normalizePath(globalPrefix) : "";
      await walkModule(mod, initialPrefix, appMiddleware, new Set());
    }

    // Fallback: if controllers exist without any @Module in the analyzed files
    if (modules.size === 0 && controllers.size > 0) {
      for (const ctrl of controllers.values()) {
        const extracted = await this.extractControllerRoutes(
          ctrl,
          "<standalone>",
          "",
          [],
          checker,
          converter,
          securitySchemes,
        );
        routes.push(...extracted);
      }
    }

    const contextExtensions = await this.extractContextExtensions(
      userFiles,
      checker,
      cwd,
    );

    diagnostics.push(...converter.diagnostics);

    if (ownsProgram) {
      await program.dispose();
    }

    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      entryFile: options.rootFiles?.[0],
      routes,
      schemas: converter.schemas,
      ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}),
      ...(Object.keys(contextExtensions).length > 0
        ? { contextExtensions }
        : {}),
      diagnostics,
    };
  }

  /**
   * Scans user source files for custom properties attached to `RequestContext`
   * via `ctx.set("key", value)` or direct assignment `ctx.key = value`, and
   * extracts their TypeScript types for auto-generating `.modwire/context.d.ts`.
   */
  private async extractContextExtensions(
    userFiles: readonly SourceFile[],
    checker: Checker,
    cwd: string,
  ): Promise<Record<string, string>> {
    const collected = new Map<string, Set<string>>();
    const metadataDir = path.resolve(cwd, ".modwire");

    const isRequestContextExpr = async (expr: Expression): Promise<boolean> => {
      try {
        const exprType = await checker.getTypeAtLocation(expr);
        const sym = await exprType.getSymbol();
        if (sym?.name === "RequestContext") {
          return true;
        }
        const typeStr = await checker.typeToString(exprType);
        return typeStr === "RequestContext";
      } catch {
        return false;
      }
    };

    const VALID_PROP_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

    const isAmbientOrBuiltinSymbol = (
      sym: Awaited<ReturnType<Type["getSymbol"]>>,
    ): boolean => {
      const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
      const declPath = decl?.path
        ? String(decl.path).replaceAll("\\", "/")
        : undefined;
      if (!declPath) return true;
      return (
        declPath.includes("node_modules/typescript/lib/") ||
        /\/lib\.[^/]+\.d\.ts$/.test(declPath)
      );
    };

    const resolveExportedImport = async (
      sym: Awaited<ReturnType<Type["getSymbol"]>>,
    ): Promise<string | undefined> => {
      if (
        !sym ||
        !sym.name ||
        sym.name === "__type" ||
        sym.name === "__object"
      ) {
        return undefined;
      }
      const decl = sym.valueDeclaration ?? sym.declarations?.[0];
      const declPath = decl?.path ? String(decl.path) : undefined;
      if (
        !decl ||
        !declPath ||
        declPath.includes("node_modules") ||
        /\/lib\.[^/]+\.d\.ts$/.test(declPath.replaceAll("\\", "/"))
      ) {
        return undefined;
      }

      const resolvedDecl = await decl.resolve();
      let isExported = false;
      if (
        resolvedDecl &&
        "modifiers" in resolvedDecl &&
        resolvedDecl.modifiers
      ) {
        for (const m of resolvedDecl.modifiers as Iterable<{
          kind: SyntaxKind;
        }>) {
          if (m.kind === SyntaxKind.ExportKeyword) {
            isExported = true;
            break;
          }
        }
      }
      if (!isExported) return undefined;

      let rel = path.relative(metadataDir, declPath).replaceAll("\\", "/");
      if (!rel.startsWith(".")) {
        rel = `./${rel}`;
      }
      if (rel.endsWith(".d.ts")) {
        rel = rel.slice(0, -".d.ts".length);
      }
      return `import("${rel}").${sym.name}`;
    };

    const formatTypeForDts = async (
      type: Type,
      depth = 0,
      seen: Set<number> = new Set(),
    ): Promise<string> => {
      if (depth > 8 || seen.has(type.id)) {
        const raw = await checker.typeToString(type);
        return raw && raw.trim().length > 0 ? raw : "unknown";
      }

      // Widen top-level string/number/boolean literal types (e.g. ctx.set("tenantId", "acme") -> string)
      if (depth === 0) {
        if ((type.flags & TypeFlags.StringLiteral) !== 0) return "string";
        if ((type.flags & TypeFlags.NumberLiteral) !== 0) return "number";
        if ((type.flags & TypeFlags.BooleanLiteral) !== 0) return "boolean";
      }

      // 1. Named type alias (e.g. `export type SessionRelations<T> = ...`)
      const aliasSym = await type.getAliasSymbol();
      if (aliasSym) {
        const aliasArgs = await type.getAliasTypeArguments();
        const qualifiedAlias = await resolveExportedImport(aliasSym);
        if (qualifiedAlias) {
          if (aliasArgs.length > 0) {
            seen.add(type.id);
            try {
              const formattedArgs = await Promise.all(
                aliasArgs.map((arg) => formatTypeForDts(arg, depth + 1, seen)),
              );
              return `${qualifiedAlias}<${formattedArgs.join(", ")}>`;
            } finally {
              seen.delete(type.id);
            }
          }
          return qualifiedAlias;
        }
        // Built-in generic alias (e.g. Partial<AuthUser>, Omit<AuthUser, "id">, Record<string, AuthUser>)
        if (
          aliasArgs.length > 0 &&
          aliasSym.name &&
          isAmbientOrBuiltinSymbol(aliasSym)
        ) {
          seen.add(type.id);
          try {
            const formattedArgs = await Promise.all(
              aliasArgs.map((arg) => formatTypeForDts(arg, depth + 1, seen)),
            );
            return `${aliasSym.name}<${formattedArgs.join(", ")}>`;
          } finally {
            seen.delete(type.id);
          }
        }
      }

      // 2. Boolean (TS represents `boolean` as a union of `true | false`)
      if ((type.flags & TypeFlags.Boolean) !== 0) {
        return "boolean";
      }

      // 3. Union types
      if (type.isUnionType()) {
        const unionTypes = await type.getTypes();
        if (unionTypes.length > 0) {
          const boolLiterals = unionTypes.filter((m) =>
            m.isBooleanLiteralType(),
          );
          const collapseBoolean = boolLiterals.length === 2;
          seen.add(type.id);
          try {
            const parts = new Set<string>();
            if (collapseBoolean) {
              parts.add("boolean");
            }
            for (const member of unionTypes) {
              if (collapseBoolean && member.isBooleanLiteralType()) {
                continue;
              }
              const formatted = await formatTypeForDts(member, depth + 1, seen);
              parts.add(
                member.isIntersectionType() ? `(${formatted})` : formatted,
              );
            }
            return [...parts].join(" | ");
          } finally {
            seen.delete(type.id);
          }
        }
      }

      // 4. Intersection types (e.g. `SessionVisible & SessionRelations<{ readonly user: true }>`)
      if (type.isIntersectionType()) {
        const intersectionTypes = await type.getTypes();
        if (intersectionTypes.length > 0) {
          seen.add(type.id);
          try {
            const parts = new Set<string>();
            for (const member of intersectionTypes) {
              const formatted = await formatTypeForDts(member, depth + 1, seen);
              parts.add(member.isUnionType() ? `(${formatted})` : formatted);
            }
            return [...parts].join(" & ");
          } finally {
            seen.delete(type.id);
          }
        }
      }

      // 5. Tuples and arrays
      if (await checker.isTupleType(type)) {
        const typeArgs = await checker.getTypeArguments(type as TypeReference);
        seen.add(type.id);
        try {
          const formattedArgs = await Promise.all(
            typeArgs.map((arg) => formatTypeForDts(arg, depth + 1, seen)),
          );
          return `[${formattedArgs.join(", ")}]`;
        } finally {
          seen.delete(type.id);
        }
      }

      if (await checker.isArrayType(type)) {
        const typeArgs = await checker.getTypeArguments(type as TypeReference);
        const sym = await type.getSymbol();
        const arrayName =
          sym?.name === "ReadonlyArray" ? "ReadonlyArray" : "Array";
        if (typeArgs[0]) {
          seen.add(type.id);
          try {
            const elem = await formatTypeForDts(typeArgs[0], depth + 1, seen);
            return `${arrayName}<${elem}>`;
          } finally {
            seen.delete(type.id);
          }
        }
      }

      // 6. Named exported interface/class (including generic instantiations like `Box<User>`)
      const sym = await type.getSymbol();
      const qualifiedSym = await resolveExportedImport(sym);
      if (qualifiedSym) {
        if (type.isTypeReference()) {
          const typeArgs = await checker.getTypeArguments(type);
          if (typeArgs.length > 0) {
            seen.add(type.id);
            try {
              const formattedArgs = await Promise.all(
                typeArgs.map((arg) => formatTypeForDts(arg, depth + 1, seen)),
              );
              return `${qualifiedSym}<${formattedArgs.join(", ")}>`;
            } finally {
              seen.delete(type.id);
            }
          }
        }
        return qualifiedSym;
      }

      // 7. Built-in generic interface/class (e.g. Map<string, AuthUser>, Set<AuthUser>, Promise<AuthUser>)
      if (
        sym?.name &&
        sym.name !== "__type" &&
        sym.name !== "__object" &&
        isAmbientOrBuiltinSymbol(sym) &&
        type.isTypeReference()
      ) {
        const typeArgs = await checker.getTypeArguments(type);
        if (typeArgs.length > 0) {
          seen.add(type.id);
          try {
            const formattedArgs = await Promise.all(
              typeArgs.map((arg) => formatTypeForDts(arg, depth + 1, seen)),
            );
            return `${sym.name}<${formattedArgs.join(", ")}>`;
          } finally {
            seen.delete(type.id);
          }
        }
      }

      // 8. Anonymous object literal types (e.g. `{ readonly user: true; }` or `{ user: AuthUser }`)
      if (
        type.isObjectType() &&
        (!sym || sym.name === "__type" || sym.name === "__object")
      ) {
        const props = await type.getProperties();
        if (props.length > 0) {
          seen.add(type.id);
          try {
            const members: string[] = [];
            for (const prop of props) {
              const propType = await checker.getTypeOfSymbol(prop);
              const optional = (prop.flags & SymbolFlags.Optional) !== 0;
              let isReadonly = false;
              const propDecl = prop.valueDeclaration ?? prop.declarations?.[0];
              if (propDecl) {
                const resolvedPropDecl = await propDecl.resolve();
                if (
                  resolvedPropDecl &&
                  "modifiers" in resolvedPropDecl &&
                  resolvedPropDecl.modifiers
                ) {
                  for (const m of resolvedPropDecl.modifiers as Iterable<{
                    kind: SyntaxKind;
                  }>) {
                    if (m.kind === SyntaxKind.ReadonlyKeyword) {
                      isReadonly = true;
                      break;
                    }
                  }
                }
              }
              const formattedProp = await formatTypeForDts(
                propType,
                depth + 1,
                seen,
              );
              const propKey = VALID_PROP_IDENT.test(prop.name)
                ? prop.name
                : JSON.stringify(prop.name);
              members.push(
                `${isReadonly ? "readonly " : ""}${propKey}${optional ? "?" : ""}: ${formattedProp};`,
              );
            }
            return `{ ${members.join(" ")} }`;
          } finally {
            seen.delete(type.id);
          }
        }
      }

      const raw = await checker.typeToString(type);
      return raw && raw.trim().length > 0 ? raw : "unknown";
    };

    const recordProp = async (key: string, valueExpr: Expression) => {
      if (!key || PROTECTED_CONTEXT_KEYS.has(key)) return;
      try {
        const valType = await checker.getTypeAtLocation(valueExpr);
        const typeStr = await formatTypeForDts(valType);
        let set = collected.get(key);
        if (!set) {
          set = new Set<string>();
          collected.set(key, set);
        }
        set.add(typeStr);
      } catch {
        // Ignore unresolvable expressions
      }
    };

    for (const sf of userFiles) {
      const pending: Array<{ key: string; expr: Expression; target: Expression }> = [];

      const visit = (node: Node): void => {
        // Pattern 1: ctx.set("prop", valueExpr)
        if (
          isCallExpression(node) &&
          isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "set" &&
          node.arguments.length >= 2
        ) {
          const keyArg = node.arguments[0]!;
          const valArg = node.arguments[1]!;
          const key =
            isStringLiteral(keyArg) || isNoSubstitutionTemplateLiteral(keyArg)
              ? keyArg.text
              : undefined;
          if (key && !PROTECTED_CONTEXT_KEYS.has(key)) {
            pending.push({
              key,
              expr: valArg,
              target: node.expression.expression,
            });
          }
        }

        // Pattern 2: ctx.prop = valueExpr (skip `this.prop = ...` inside RequestContext itself)
        if (
          isBinaryExpression(node) &&
          node.operatorToken.kind === SyntaxKind.EqualsToken &&
          isPropertyAccessExpression(node.left) &&
          node.left.expression.kind !== SyntaxKind.ThisKeyword
        ) {
          const key = node.left.name.text;
          if (!PROTECTED_CONTEXT_KEYS.has(key)) {
            pending.push({
              key,
              expr: node.right,
              target: node.left.expression,
            });
          }
        }

        node.forEachChild(visit);
      };

      sf.forEachChild(visit);

      for (const item of pending) {
        if (await isRequestContextExpr(item.target)) {
          await recordProp(item.key, item.expr);
        }
      }
    }

    const result: Record<string, string> = {};
    for (const [key, types] of [...collected.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      result[key] = [...types].join(" | ");
    }
    return result;
  }

  private async extractControllerRoutes(
    ctrl: ParsedControllerInfo,
    moduleName: string,
    modulePrefix: string,
    moduleMiddleware: readonly Expression[],
    checker: Checker,
    converter: TypeToSchemaConverter,
    securitySchemes: Record<string, OpenApiSecurityScheme>,
  ): Promise<ExtractedRouteMetadata[]> {
    const result: ExtractedRouteMetadata[] = [];
    const defaultTag = ctrl.name.replace(/Controller$/, "") || ctrl.name;

    for (const member of ctrl.node.members) {
      if (!isMethodDeclaration(member)) continue;
      const decorators = getDecorators(member);

      let httpMethod: HttpMethod | undefined;
      let routePath = "/";
      let isSseRoute = false;
      let explicitStatus: number | undefined;
      let opSummary: string | undefined;
      let opDescription: string | undefined;
      let opTags: string[] | undefined;
      let opDeprecated: boolean | undefined;
      const customResponses: ExtractedResponseMetadata[] = [];
      const routeMiddleware: Expression[] = [];
      let routeSkipRateLimit: boolean | undefined;
      let hasRouteRateLimit = false;

      for (const dec of decorators) {
        const info = getDecoratorCall(dec);
        if (!info) continue;

        if (info.name in HTTP_DECORATOR_MAP) {
          httpMethod = HTTP_DECORATOR_MAP[info.name];
          routePath = getStringLiteralValue(info.call.arguments[0]) ?? "/";
        } else if (info.name === "Sse") {
          httpMethod = "GET";
          isSseRoute = true;
          routePath = getStringLiteralValue(info.call.arguments[0]) ?? "/";
        } else if (info.name === "UseMiddleware") {
          routeMiddleware.push(...info.call.arguments);
        } else if (info.name === "SkipRateLimit") {
          const firstArg = info.call.arguments[0];
          routeSkipRateLimit = firstArg?.kind !== SyntaxKind.FalseKeyword;
        } else if (info.name === "RateLimit") {
          hasRouteRateLimit = true;
        } else if (info.name === "HttpCode") {
          const arg = info.call.arguments[0];
          if (arg && isNumericLiteral(arg)) {
            explicitStatus = Number(arg.text);
          }
        } else if (info.name === "ApiOperation") {
          const arg = info.call.arguments[0];
          if (arg && isObjectLiteralExpression(arg)) {
            opSummary = getStringLiteralValue(getObjectProperty(arg, "summary"));
            opDescription = getStringLiteralValue(
              getObjectProperty(arg, "description"),
            );
            const tagsExpr = getObjectProperty(arg, "tags");
            if (tagsExpr && isArrayLiteralExpression(tagsExpr)) {
              opTags = tagsExpr.elements
                .map((e) => getStringLiteralValue(e))
                .filter((s): s is string => s !== undefined);
            }
            const depExpr = getObjectProperty(arg, "deprecated");
            if (depExpr?.kind === SyntaxKind.TrueKeyword) {
              opDeprecated = true;
            }
          }
        } else if (info.name === "ApiResponse") {
          const statusArg = info.call.arguments[0];
          const optsArg = info.call.arguments[1];
          if (statusArg && isNumericLiteral(statusArg)) {
            const status = Number(statusArg.text);
            let description = `Response ${status}`;
            let contentType: string | undefined;
            if (optsArg && isObjectLiteralExpression(optsArg)) {
              description =
                getStringLiteralValue(getObjectProperty(optsArg, "description")) ??
                description;
              contentType = getStringLiteralValue(
                getObjectProperty(optsArg, "contentType"),
              );
            }
            customResponses.push({ status, description, contentType });
          }
        }
      }

      if (!httpMethod) continue;

      const handlerName = isIdentifier(member.name)
        ? member.name.text
        : "<anonymous>";
      const fullPath = normalizePath(modulePrefix, ctrl.path, routePath);
      const locationPrefix = `${ctrl.name}.${handlerName}`;

      // JSDoc summary/description
      const methodSym = await checker.getSymbolOfDeclaration(member);
      const jsDocComment = await checker.getDocumentationCommentOfSymbol(methodSym);
      const summary = opSummary ?? (jsDocComment ? jsDocComment.split("\n")[0] : undefined);
      const description = opDescription ?? (jsDocComment || undefined);

      // Extract parameters & request body
      const params: ExtractedParamMetadata[] = [];
      let body: ExtractedBodyMetadata | undefined;
      const uploadFields: ExtractedUploadField[] = [];

      for (let i = 0; i < member.parameters.length; i++) {
        const param = member.parameters[i]!;
        const extractedParam = await this.extractParameter(
          param,
          i,
          ctrl.file,
          locationPrefix,
          checker,
          converter,
        );
        if (!extractedParam) continue;
        if (extractedParam.kind === "body") {
          body = extractedParam.body;
        } else if (extractedParam.kind === "upload") {
          uploadFields.push(extractedParam.upload);
        } else {
          params.push(...extractedParam.params);
        }
      }

      // Merge @UploadedFile() / @UploadedFiles() (and any companion @Body()) into multipart/form-data
      if (uploadFields.length > 0) {
        const properties: Record<string, JsonSchema> = {};
        const required: string[] = [];
        const encoding: Record<string, { readonly contentType?: string }> = {};

        if (body) {
          const refPrefix = "#/components/schemas/";
          const resolvedBody = body.schema.$ref?.startsWith(refPrefix)
            ? converter.schemas[body.schema.$ref.slice(refPrefix.length)]
            : body.schema;
          if (resolvedBody?.properties) {
            for (const [propName, propSchema] of Object.entries(
              resolvedBody.properties,
            )) {
              properties[propName] = propSchema;
            }
            for (const reqKey of resolvedBody.required ?? []) {
              if (!required.includes(reqKey)) {
                required.push(reqKey);
              }
            }
          }
        }

        for (const upload of uploadFields) {
          const descParts: string[] = [];
          if (
            upload.maxSize !== undefined &&
            Number.isFinite(upload.maxSize)
          ) {
            descParts.push(`Max size: ${upload.maxSize} bytes`);
          }
          if (
            upload.maxTotalSize !== undefined &&
            Number.isFinite(upload.maxTotalSize)
          ) {
            descParts.push(`Max total size: ${upload.maxTotalSize} bytes`);
          }
          if (upload.allowedMimeTypes && upload.allowedMimeTypes.length > 0) {
            descParts.push(
              `Allowed MIME types: ${upload.allowedMimeTypes.join(", ")}`,
            );
            encoding[upload.field] = {
              contentType: upload.allowedMimeTypes.join(", "),
            };
          }
          const desc = descParts.length > 0 ? descParts.join(". ") : undefined;

          if (upload.multiple) {
            properties[upload.field] = {
              type: "array",
              items: { type: "string", format: "binary" },
              ...(upload.minCount !== undefined
                ? { minItems: upload.minCount }
                : {}),
              ...(upload.maxCount !== undefined
                ? { maxItems: upload.maxCount }
                : {}),
              ...(desc ? { description: desc } : {}),
            };
          } else {
            properties[upload.field] = {
              type: "string",
              format: "binary",
              ...(desc ? { description: desc } : {}),
            };
          }

          if (upload.required && !required.includes(upload.field)) {
            required.push(upload.field);
          }
        }

        const multipartBody: ExtractedBodyMetadata & {
          readonly encoding?: Record<string, { readonly contentType?: string }>;
        } = {
          required: required.length > 0,
          contentType: "multipart/form-data",
          schema: {
            type: "object",
            properties,
            ...(required.length > 0 ? { required } : {}),
          },
          ...(Object.keys(encoding).length > 0 ? { encoding } : {}),
        };
        body = multipartBody;
      }

      // Extract return type (unwrapping Promise<T>)
      const signature = await checker.getSignatureFromDeclaration(member);
      const rawReturnType = await signature.getReturnType();
      const awaitedType =
        (await checker.getAwaitedType(rawReturnType)) ?? rawReturnType;

      const responses: ExtractedResponseMetadata[] = [...customResponses];
      const hasSuccessOverride = responses.some(
        (r) => r.status >= 200 && r.status < 300,
      );

      if (!hasSuccessOverride) {
        if (isSseRoute) {
          const returnSym = await awaitedType.getSymbol();
          const returnSymName = returnSym?.name;
          let sseSchema: JsonSchema = {
            type: "string",
            description: "Server-Sent Events stream",
          };
          if (
            (returnSymName === "AsyncGenerator" ||
              returnSymName === "AsyncIterable" ||
              returnSymName === "AsyncIterableIterator") &&
            awaitedType.isTypeReference()
          ) {
            const typeArgs = await checker.getTypeArguments(awaitedType);
            if (typeArgs[0]) {
              sseSchema = await converter.convert(typeArgs[0], {
                file: ctrl.file,
                locationLabel: `${locationPrefix} SSE event type`,
              });
            }
          } else if (
            returnSymName !== "Response" &&
            !isVoidOrUndefinedType(awaitedType.flags)
          ) {
            sseSchema = await converter.convert(awaitedType, {
              file: ctrl.file,
              locationLabel: `${locationPrefix} SSE return type`,
            });
          }
          responses.push({
            status: explicitStatus ?? 200,
            description: "Server-Sent Events stream",
            contentType: "text/event-stream",
            schema: sseSchema,
          });
        } else if (isVoidOrUndefinedType(awaitedType.flags)) {
          responses.push({
            status: explicitStatus ?? 204,
            description: "No content",
          });
        } else {
          const schema = await converter.convert(awaitedType, {
            file: ctrl.file,
            locationLabel: `${locationPrefix} return type`,
          });
          const contentType =
            awaitedType.flags & TypeFlags.String
              ? "text/plain"
              : "application/json";
          responses.push({
            status: explicitStatus ?? 200,
            description: "Successful response",
            contentType,
            schema,
          });
        }
      }

      const effectiveSkipRateLimit =
        routeSkipRateLimit !== undefined
          ? routeSkipRateLimit
          : hasRouteRateLimit
            ? false
            : Boolean(ctrl.skipRateLimit);

      // Interprocedural static scan for thrown errors & auth security schemes across middleware, controller & services
      const { errorHints, security } = await this.scanBehavior(
        member,
        checker,
        [...moduleMiddleware, ...ctrl.middleware, ...routeMiddleware],
        securitySchemes,
        effectiveSkipRateLimit,
      );

      result.push({
        method: httpMethod,
        path: fullPath,
        controller: ctrl.name,
        handler: handlerName,
        module: moduleName,
        summary,
        description,
        tags: opTags ?? [defaultTag],
        deprecated: opDeprecated,
        params,
        body,
        responses,
        errorHints,
        ...(security.length > 0 ? { security } : {}),
      });
    }

    return result;
  }

  private async extractParameter(
    param: ParameterDeclaration,
    index: number,
    file: string,
    locationPrefix: string,
    checker: Checker,
    converter: TypeToSchemaConverter,
  ): Promise<
    | { kind: "params"; params: ExtractedParamMetadata[] }
    | { kind: "body"; body: ExtractedBodyMetadata }
    | { kind: "upload"; upload: ExtractedUploadField }
    | null
  > {
    const decorators = getDecorators(param);
    for (const dec of decorators) {
      const info = getDecoratorCall(dec);
      if (!info) continue;

      const paramName = isIdentifier(param.name) ? param.name.text : `arg${index}`;
      const isOptional =
        (await checker.isOptionalParameter(param)) ||
        param.initializer !== undefined;
      const paramType = await checker.getTypeAtLocation(param);

      if (info.name === "UploadedFile" || info.name === "UploadedFiles") {
        const multiple = info.name === "UploadedFiles";
        const arg0 = info.call.arguments[0];
        const arg1 = info.call.arguments[1];
        const explicitField = getStringLiteralValue(arg0);
        const optsExpr =
          explicitField !== undefined
            ? arg1
            : arg0 && isObjectLiteralExpression(arg0)
              ? arg0
              : undefined;

        let field = explicitField;
        let maxSize: number | undefined;
        let maxTotalSize: number | undefined;
        let minCount: number | undefined;
        let maxCount: number | undefined;
        let allowedMimeTypes: string[] | undefined;
        let explicitRequired: boolean | undefined;

        if (optsExpr && isObjectLiteralExpression(optsExpr)) {
          field ??= getStringLiteralValue(getObjectProperty(optsExpr, "field"));
          maxSize = evaluateNumericExpression(
            getObjectProperty(optsExpr, "maxSize"),
          );
          maxTotalSize = evaluateNumericExpression(
            getObjectProperty(optsExpr, "maxTotalSize"),
          );
          minCount = evaluateNumericExpression(
            getObjectProperty(optsExpr, "minCount"),
          );
          maxCount = evaluateNumericExpression(
            getObjectProperty(optsExpr, "maxCount"),
          );
          allowedMimeTypes = extractStringLiteralArray(
            getObjectProperty(optsExpr, "allowedMimeTypes"),
          );
          const reqExpr = getObjectProperty(optsExpr, "required");
          if (reqExpr?.kind === SyntaxKind.TrueKeyword) {
            explicitRequired = true;
          } else if (reqExpr?.kind === SyntaxKind.FalseKeyword) {
            explicitRequired = false;
          }
        }

        const resolvedField = field ?? (multiple ? "files" : "file");
        const resolvedRequired =
          explicitRequired !== undefined
            ? explicitRequired
            : multiple && minCount !== undefined
              ? minCount > 0
              : !isOptional;

        return {
          kind: "upload",
          upload: {
            field: resolvedField,
            multiple,
            required: resolvedRequired,
            ...(maxSize !== undefined ? { maxSize } : {}),
            ...(maxTotalSize !== undefined ? { maxTotalSize } : {}),
            ...(minCount !== undefined ? { minCount } : {}),
            ...(maxCount !== undefined ? { maxCount } : {}),
            ...(allowedMimeTypes ? { allowedMimeTypes } : {}),
          },
        };
      }

      if (info.name === "Body") {
        let schema = await converter.convert(paramType, {
          file,
          locationLabel: `${locationPrefix}(@Body ${paramName})`,
        });
        const schemaArg = info.call.arguments[0];
        const schemaExtracted = schemaArg
          ? await extractStandardSchemaConstraints(schemaArg, checker)
          : null;
        if (schemaExtracted) {
          schema = mergeSchemaConstraints(
            schema,
            schemaExtracted.schema,
            converter.schemas,
          );
        }

        // Hoist named `@Body(SchemaIdent)` object DTOs (e.g. `type Foo = z.infer<typeof Foo>`)
        // into `components.schemas` as a `$ref` when TypeScript expanded the alias to an inline object.
        if (
          !schema.$ref &&
          schema.type === "object" &&
          schema.properties &&
          schemaArg &&
          isIdentifier(schemaArg)
        ) {
          let preferredName = schemaArg.text;
          if (
            param.type &&
            isTypeReferenceNode(param.type) &&
            isIdentifier(param.type.typeName) &&
            !param.type.typeArguments?.length
          ) {
            preferredName = param.type.typeName.text;
          }
          const serialized = JSON.stringify(schema);
          let refName = preferredName;
          const existing = converter.schemas[refName];
          if (existing && JSON.stringify(existing) !== serialized) {
            let suffix = 2;
            while (
              converter.schemas[`${preferredName}_${suffix}`] &&
              JSON.stringify(converter.schemas[`${preferredName}_${suffix}`]) !==
                serialized
            ) {
              suffix++;
            }
            refName = `${preferredName}_${suffix}`;
          }
          converter.schemas[refName] = schema;
          schema = { $ref: `#/components/schemas/${refName}` };
        }

        return {
          kind: "body",
          body: {
            required: !isOptional && !(schemaExtracted?.optional ?? false),
            contentType: "application/json",
            schema,
          },
        };
      }

      const inMap: Record<string, ExtractedParamMetadata["in"]> = {
        Param: "path",
        Query: "query",
        Headers: "header",
        Cookies: "cookie",
      };

      const paramIn = inMap[info.name];
      if (!paramIn) continue;

      const arg0 = info.call.arguments[0];
      const explicitKey = getStringLiteralValue(arg0);
      const schemaArg =
        explicitKey !== undefined ? info.call.arguments[1] : arg0;
      const name = explicitKey ?? paramName;

      let schema = await converter.convert(paramType, {
        file,
        locationLabel: `${locationPrefix}(@${info.name} ${name})`,
      });
      const schemaExtracted = schemaArg
        ? await extractStandardSchemaConstraints(schemaArg, checker)
        : null;
      if (schemaExtracted) {
        schema = mergeSchemaConstraints(
          schema,
          schemaExtracted.schema,
          converter.schemas,
        );
      }

      // Whole-object parameter decorator (e.g. `@Query(ListQueryDto)` or `@Query() q: { page?: number }`):
      // expand each object property into its own OpenAPI parameter entry.
      if (explicitKey === undefined) {
        const refPrefix = "#/components/schemas/";
        const resolved = schema.$ref?.startsWith(refPrefix)
          ? converter.schemas[schema.$ref.slice(refPrefix.length)]
          : schema;
        if (
          resolved &&
          resolved.type === "object" &&
          resolved.properties &&
          Object.keys(resolved.properties).length > 0
        ) {
          const requiredSet = new Set(resolved.required ?? []);
          const expanded: ExtractedParamMetadata[] = Object.entries(
            resolved.properties,
          ).map(([propName, propSchema]) => ({
            index,
            in: paramIn,
            name: paramIn === "header" ? propName.toLowerCase() : propName,
            required: paramIn === "path" ? true : requiredSet.has(propName),
            schema: propSchema,
            ...(propSchema.description
              ? { description: propSchema.description }
              : {}),
          }));
          return { kind: "params", params: expanded };
        }
      }

      // Preserve TypeScript default parameter initializer (e.g. `@Query("page") page = 1`)
      if (param.initializer && schema.default === undefined && !schema.$ref) {
        const defaultVal = extractLiteralDefault(param.initializer);
        if (defaultVal !== undefined) {
          schema = { ...schema, default: defaultVal };
        }
      }

      return {
        kind: "params",
        params: [
          {
            index,
            in: paramIn,
            name: paramIn === "header" ? name.toLowerCase() : name,
            required:
              paramIn === "path"
                ? true
                : !isOptional && !(schemaExtracted?.optional ?? false),
            schema,
            ...(schema.description ? { description: schema.description } : {}),
          },
        ],
      };
    }

    return null;
  }

  private async scanBehavior(
    method: MethodDeclaration,
    checker: Checker,
    middlewareExprs: readonly Expression[],
    securitySchemes: Record<string, OpenApiSecurityScheme>,
    skipRateLimit = false,
  ): Promise<{
    errorHints: ExtractedErrorHint[];
    security: Record<string, readonly string[]>[];
  }> {
    const seenStatuses = new Set<number>();
    const hints: ExtractedErrorHint[] = [];
    const routeSecurityNames = new Set<string>();
    const visitedDecls = new Set<string>();
    const MAX_CALL_DEPTH = 6;

    const recordHint = (status: number, code: string, description: string) => {
      if (!seenStatuses.has(status)) {
        seenStatuses.add(status);
        hints.push({ status, code, description });
      }
    };

    const recordSecurityScheme = (
      name: string,
      scheme: OpenApiSecurityScheme,
    ) => {
      if (!(name in securitySchemes)) {
        securitySchemes[name] = scheme;
      }
      routeSecurityNames.add(name);
      // Auth-protected routes always document 401 Unauthorized
      recordHint(401, "UNAUTHORIZED", "UnauthorizedError (UNAUTHORIZED)");
    };

    const detectSecurityInMiddlewareBody = (
      body: Node,
      hasAuthError: boolean,
    ) => {
      const readHeaders = new Set<string>();
      const stringLiterals: string[] = [];
      let readsCookies = false;
      const cookieNames = new Set<string>();

      walkNodes(body, (node) => {
        if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) {
          stringLiterals.push(node.text);
        }
        if (
          isCallExpression(node) &&
          isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "get"
        ) {
          const receiver = node.expression.expression;
          if (
            isPropertyAccessExpression(receiver) &&
            receiver.name.text === "headers"
          ) {
            const headerName = getStringLiteralValue(node.arguments[0]);
            if (headerName) {
              readHeaders.add(headerName.toLowerCase());
            }
          }
        }
        if (
          isPropertyAccessExpression(node) &&
          isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "cookies"
        ) {
          readsCookies = true;
          cookieNames.add(node.name.text);
        }
      });

      const mentionsBearer = stringLiterals.some((s) =>
        /\bbearer\b/i.test(s),
      );
      const mentionsBasic = stringLiterals.some((s) => /\bbasic\b/i.test(s));

      // 1. Authorization header -> Bearer or Basic HTTP auth
      if (readHeaders.has("authorization")) {
        if (mentionsBasic && !mentionsBearer) {
          recordSecurityScheme("basicAuth", {
            type: "http",
            scheme: "basic",
          });
        } else {
          recordSecurityScheme("bearerAuth", {
            type: "http",
            scheme: "bearer",
            bearerFormat: stringLiterals.some((s) => /\bjwt\b/i.test(s))
              ? "JWT"
              : undefined,
          });
        }
      }

      // 2. API key header (e.g. x-api-key) combined with auth check
      for (const h of readHeaders) {
        if (h === "authorization") continue;
        if (h.includes("api-key") || h.includes("token") || (hasAuthError && h.startsWith("x-"))) {
          recordSecurityScheme("apiKeyAuth", {
            type: "apiKey",
            in: "header",
            name: h,
          });
        }
      }

      // 3. Cookie-based auth when middleware throws Unauthorized/Forbidden
      if (readsCookies && hasAuthError) {
        const cookieName = [...cookieNames][0] ?? "session";
        recordSecurityScheme("cookieAuth", {
          type: "apiKey",
          in: "cookie",
          name: cookieName,
        });
      }
    };

    const scanBody = async (
      body: Node,
      depth: number,
      inMiddleware: boolean,
    ): Promise<void> => {
      const throwExprs: Expression[] = [];
      const callExprs: CallExpression[] = [];

      walkNodes(body, (node) => {
        if (isThrowStatement(node) && node.expression) {
          throwExprs.push(node.expression);
        } else if (isCallExpression(node)) {
          callExprs.push(node);
        }
      });

      let threwAuthError = false;

      // 1. Inspect direct `throw new SomeError(...)` statements
      for (const expr of throwExprs) {
        if (!isNewExpression(expr) || !isIdentifier(expr.expression)) continue;
        const errIdent = expr.expression;
        const errName = errIdent.text;

        const known = KNOWN_HTTP_ERRORS[errName];
        if (known) {
          if (known.status === 401 || known.status === 403) {
            threwAuthError = true;
          }
          recordHint(known.status, known.code, `${errName} (${known.code})`);
          continue;
        }

        // Check if it is a custom AppError subclass with static defaultStatus / defaultCode
        const custom = await this.resolveCustomAppError(errIdent, checker);
        if (custom) {
          if (custom.status === 401 || custom.status === 403) {
            threwAuthError = true;
          }
          recordHint(custom.status, custom.code, `${errName} (${custom.code})`);
        }
      }

      // 2. Follow calls into project methods/functions (e.g. this.tasks.findOne() -> this.findOne())
      if (depth < MAX_CALL_DEPTH) {
        for (const call of callExprs) {
          await scanCalleeExpression(call.expression, depth + 1, inMiddleware);
        }
      }

      // 3. Detect OpenAPI security schemes in middleware bodies
      if (inMiddleware) {
        detectSecurityInMiddlewareBody(
          body,
          threwAuthError || seenStatuses.has(401) || seenStatuses.has(403),
        );
      }
    };

    const scanCalleeExpression = async (
      expr: Expression,
      depth: number,
      inMiddleware: boolean,
    ): Promise<void> => {
      const targetNode = isPropertyAccessExpression(expr) ? expr.name : expr;

      let sym = await checker.getSymbolAtLocation(targetNode);
      if (!sym) return;
      if (sym.flags & SymbolFlags.Alias) {
        sym = await checker.getAliasedSymbol(sym);
      }

      const declHandle = sym.valueDeclaration ?? sym.declarations[0];
      if (!declHandle) return;

      const handlePath = String(declHandle.path);
      if (
        handlePath.includes("node_modules") ||
        handlePath.endsWith(".d.ts")
      ) {
        return;
      }

      const visitKey = `${inMiddleware ? "mw:" : "fn:"}${handlePath}:${declHandle.index}`;
      if (visitedDecls.has(visitKey)) return;
      visitedDecls.add(visitKey);

      const decl = await declHandle.resolve();
      if (!decl) return;

      let calleeBody: Node | undefined;
      if (isClassDeclaration(decl)) {
        // Class-based middleware: scan its `use(...)` method body
        for (const member of decl.members) {
          if (
            isMethodDeclaration(member) &&
            isIdentifier(member.name) &&
            member.name.text === "use" &&
            member.body
          ) {
            calleeBody = member.body;
            break;
          }
        }
      } else if (
        isMethodDeclaration(decl) ||
        isFunctionDeclaration(decl) ||
        isArrowFunction(decl) ||
        isFunctionExpression(decl)
      ) {
        calleeBody = decl.body;
      } else if (isVariableDeclaration(decl) && decl.initializer) {
        if (
          isArrowFunction(decl.initializer) ||
          isFunctionExpression(decl.initializer)
        ) {
          calleeBody = decl.initializer.body;
        } else if (inMiddleware && isCallExpression(decl.initializer)) {
          if (isRateLimitCall(decl.initializer)) {
            if (!skipRateLimit) {
              recordHint(
                429,
                "TOO_MANY_REQUESTS",
                "TooManyRequestsError (TOO_MANY_REQUESTS)",
              );
            }
            return;
          }
          await scanCalleeExpression(
            decl.initializer.expression,
            depth + 1,
            true,
          );
          return;
        }
      }

      if (calleeBody) {
        await scanBody(calleeBody, depth, inMiddleware);
      }
    };

    const isRateLimitCall = (call: CallExpression): boolean => {
      const callee = call.expression;
      const fnName = isIdentifier(callee)
        ? callee.text
        : isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      return fnName === "rateLimitMiddleware" || fnName === "enableRateLimit";
    };

    // Scan attached middleware (app -> module -> controller -> route)
    for (const mwExpr of middlewareExprs) {
      if (isArrowFunction(mwExpr) || isFunctionExpression(mwExpr)) {
        await scanBody(mwExpr.body, 0, true);
      } else if (isCallExpression(mwExpr)) {
        if (isRateLimitCall(mwExpr)) {
          if (!skipRateLimit) {
            recordHint(
              429,
              "TOO_MANY_REQUESTS",
              "TooManyRequestsError (TOO_MANY_REQUESTS)",
            );
          }
          continue;
        }
        await scanCalleeExpression(mwExpr.expression, 0, true);
      } else {
        await scanCalleeExpression(mwExpr, 0, true);
      }
    }

    if (method.body) {
      await scanBody(method.body, 0, false);
    }

    const security = [...routeSecurityNames].map((name) => ({ [name]: [] }));
    return { errorHints: hints, security };
  }

  private async resolveCustomAppError(
    ident: Node,
    checker: Checker,
  ): Promise<{ status: number; code: string } | null> {
    let sym = await checker.getSymbolAtLocation(ident);
    if (!sym) return null;
    if (sym.flags & SymbolFlags.Alias) {
      sym = await checker.getAliasedSymbol(sym);
    }

    const declHandle = sym.valueDeclaration ?? sym.declarations[0];
    if (!declHandle) return null;
    const decl = await declHandle.resolve();
    if (!decl || !isClassDeclaration(decl)) return null;

    let status: number | undefined;
    let code: string | undefined;

    for (const member of decl.members) {
      if (!isPropertyDeclaration(member) || !member.initializer) continue;
      if (!isIdentifier(member.name)) continue;
      if (member.name.text === "defaultStatus" && isNumericLiteral(member.initializer)) {
        status = Number(member.initializer.text);
      } else if (member.name.text === "defaultCode") {
        code = getStringLiteralValue(member.initializer);
      }
    }

    if (status !== undefined) {
      return { status, code: code ?? "APP_ERROR" };
    }
    return null;
  }

  private async resolveProgramConfig(
    api: API,
    cwd: string,
    options: AnalyzeOptions,
  ) {
    const tsconfigPath = path.resolve(
      cwd,
      options.tsconfigPath ?? "tsconfig.json",
    );

    const hasTsconfig = existsSync(tsconfigPath);
    const parsed = hasTsconfig
      ? await api.parseConfigFile(tsconfigPath)
      : undefined;

    const rootFiles =
      options.rootFiles && options.rootFiles.length > 0
        ? options.rootFiles.map((f) => path.resolve(cwd, f))
        : (parsed?.fileNames ?? []);

    // Include auto-generated `.modwire/context.d.ts` if present so `ctx.get()` / `ctx.<prop>`
    // augmentations are visible during type checking.
    const contextDts = path.resolve(cwd, ".modwire", "context.d.ts");
    if (existsSync(contextDts) && !rootFiles.includes(contextDts)) {
      rootFiles.push(contextDts);
    }

    const compilerOptions = parsed
      ? {
          ...parsed.options,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          allowImportingTsExtensions: true,
          noEmit: true,
        }
      : {
          target: ScriptTarget.ESNext,
          module: ModuleKind.Preserve,
          moduleResolution: ModuleResolutionKind.Bundler,
          allowImportingTsExtensions: true,
          noEmit: true,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          strict: true,
          skipLibCheck: true,
          types: ["bun"],
        };

    return { rootFiles, compilerOptions };
  }

  private async acquireIncrementalProgram(
    api: API,
    cwd: string,
    options: AnalyzeOptions,
  ): Promise<Program> {
    if (this.snapshot && this.snapshotProgramId !== undefined) {
      const changed = (options.changedFiles ?? []).map((f) =>
        path.resolve(cwd, f),
      );
      api.clearSourceFileCache();

      const layerFiles: Record<string, string> = {};
      for (const abs of changed) {
        if (existsSync(abs)) {
          layerFiles[abs] = await readFile(abs, "utf8");
        }
      }

      const prev = this.snapshot;
      const next = await prev.update({
        ensurePrograms: true,
        fileNotifications:
          changed.length > 0 ? { changed } : { invalidateAll: true },
        ...(Object.keys(layerFiles).length > 0
          ? {
              fileSystem: {
                kind: "layer" as const,
                files: layerFiles,
              },
            }
          : {}),
      });
      this.snapshot = next;
      await prev.dispose();

      const reused = next.getProgram(this.snapshotProgramId);
      if (reused) return reused;
    }

    const { rootFiles, compilerOptions } = await this.resolveProgramConfig(
      api,
      cwd,
      options,
    );
    const snap = await api.createSnapshot({
      createPrograms: [{ rootFiles, compilerOptions }],
    });
    const created = snap.operation.createdPrograms[0];
    if (!created) {
      await snap.dispose();
      throw new Error("Failed to create incremental TypeScript snapshot program");
    }
    this.snapshot = snap;
    this.snapshotProgramId = created.id;
    return created;
  }

  private async createProgram(
    api: API,
    cwd: string,
    options: AnalyzeOptions,
  ): Promise<Program> {
    const { rootFiles, compilerOptions } = await this.resolveProgramConfig(
      api,
      cwd,
      options,
    );
    return api.createProgram(rootFiles, compilerOptions);
  }

  private convertTsDiagnostic(d: Diagnostic): AnalyzerDiagnostic {
    const severity =
      d.category === DiagnosticCategory.Error ? "error" : "warning";
    const message =
      typeof d.text === "string" ? d.text : String(d.text);
    return {
      severity,
      code: `TS${d.code}`,
      message,
      file: d.fileName,
    };
  }
}
