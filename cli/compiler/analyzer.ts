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
  OpenApiSecurityScheme,
} from "modwire";
import { TypeToSchemaConverter } from "./type-converter.ts";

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
    let detectedGlobalPrefix = "";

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

      if (!detectedGlobalPrefix) {
        walkNodes(sourceFile, (node) => {
          if (detectedGlobalPrefix || !isCallExpression(node)) return;
          if (
            isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "setGlobalPrefix"
          ) {
            const p = getStringLiteralValue(node.arguments[0]);
            if (p) detectedGlobalPrefix = p;
          }
        });
      }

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

    const rootModules: ParsedModuleInfo[] = [];
    if (options.rootModuleName) {
      const explicit = modules.get(options.rootModuleName);
      if (explicit) rootModules.push(explicit);
    } else {
      for (const mod of modules.values()) {
        if (!importedSet.has(mod.name)) {
          rootModules.push(mod);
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

    const initialPrefix = detectedGlobalPrefix
      ? normalizePath(detectedGlobalPrefix)
      : "";

    for (const root of rootModules) {
      await walkModule(root, initialPrefix, [], new Set());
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
      diagnostics,
    };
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
      let explicitStatus: number | undefined;
      let opSummary: string | undefined;
      let opDescription: string | undefined;
      let opTags: string[] | undefined;
      let opDeprecated: boolean | undefined;
      const customResponses: ExtractedResponseMetadata[] = [];
      const routeMiddleware: Expression[] = [];

      for (const dec of decorators) {
        const info = getDecoratorCall(dec);
        if (!info) continue;

        if (info.name in HTTP_DECORATOR_MAP) {
          httpMethod = HTTP_DECORATOR_MAP[info.name];
          routePath = getStringLiteralValue(info.call.arguments[0]) ?? "/";
        } else if (info.name === "UseMiddleware") {
          routeMiddleware.push(...info.call.arguments);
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
        } else {
          params.push(extractedParam.param);
        }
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
        if (isVoidOrUndefinedType(awaitedType.flags)) {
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

      // Interprocedural static scan for thrown errors & auth security schemes across middleware, controller & services
      const { errorHints, security } = await this.scanBehavior(
        member,
        checker,
        [...moduleMiddleware, ...ctrl.middleware, ...routeMiddleware],
        securitySchemes,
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
    | { kind: "param"; param: ExtractedParamMetadata }
    | { kind: "body"; body: ExtractedBodyMetadata }
    | null
  > {
    const decorators = getDecorators(param);
    for (const dec of decorators) {
      const info = getDecoratorCall(dec);
      if (!info) continue;

      const paramName = isIdentifier(param.name) ? param.name.text : `arg${index}`;
      const isOptional = await checker.isOptionalParameter(param);
      const paramType = await checker.getTypeAtLocation(param);

      if (info.name === "Body") {
        const schema = await converter.convert(paramType, {
          file,
          locationLabel: `${locationPrefix}(@Body ${paramName})`,
        });
        return {
          kind: "body",
          body: {
            required: !isOptional,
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

      const explicitKey = getStringLiteralValue(info.call.arguments[0]);
      const name = explicitKey ?? paramName;
      const schema = await converter.convert(paramType, {
        file,
        locationLabel: `${locationPrefix}(@${info.name} ${name})`,
      });

      return {
        kind: "param",
        param: {
          index,
          in: paramIn,
          name,
          required: paramIn === "path" ? true : !isOptional,
          schema,
        },
      };
    }

    return null;
  }

  private async scanBehavior(
    method: MethodDeclaration,
    checker: Checker,
    middlewareExprs: readonly Expression[],
    securitySchemes: Record<string, OpenApiSecurityScheme>,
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
        }
      }

      if (calleeBody) {
        await scanBody(calleeBody, depth, inMiddleware);
      }
    };

    // Scan attached middleware (module -> controller -> route)
    for (const mwExpr of middlewareExprs) {
      if (isArrowFunction(mwExpr) || isFunctionExpression(mwExpr)) {
        await scanBody(mwExpr.body, 0, true);
      } else if (isCallExpression(mwExpr)) {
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
