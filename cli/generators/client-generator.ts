import type {
  ExtractedAppMetadata,
  ExtractedRouteMetadata,
  JsonSchema,
} from "modwire";

export interface ClientGeneratorOptions {
  /** Factory function name (default: `"createClient"`). */
  readonly factoryName?: string;
  /** Exported client interface name (default: `"ModwireClient"`). */
  readonly clientTypeName?: string;
}

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatPropKey(key: string): string {
  return VALID_IDENT_RE.test(key) ? key : JSON.stringify(key);
}

function toCamelCase(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_$]+/g, " ").trim();
  if (!cleaned) return "api";
  const parts = cleaned.split(/\s+/);
  return parts
    .map((part, idx) =>
      idx === 0
        ? part.charAt(0).toLowerCase() + part.slice(1)
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
}

function toPascalCase(name: string): string {
  const camel = toCamelCase(name);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

function controllerToGroupName(controllerName: string): string {
  const stripped = controllerName.replace(/Controller$/, "") || controllerName;
  const camel = toCamelCase(stripped);
  return VALID_IDENT_RE.test(camel) ? camel : "api";
}

function jsonSchemaToTsType(
  schema: JsonSchema | undefined,
  indent = 0,
): string {
  if (!schema || Object.keys(schema).length === 0) {
    return "unknown";
  }

  const refPrefix = "#/components/schemas/";
  if (schema.$ref?.startsWith(refPrefix)) {
    const refName = schema.$ref.slice(refPrefix.length);
    return VALID_IDENT_RE.test(refName) ? refName : "unknown";
  }

  if (schema.const !== undefined) {
    return JSON.stringify(schema.const);
  }

  if (schema.enum && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }

  if (schema.anyOf && schema.anyOf.length > 0) {
    return schema.anyOf
      .map((branch) => jsonSchemaToTsType(branch, indent))
      .join(" | ");
  }

  if (schema.oneOf && schema.oneOf.length > 0) {
    return schema.oneOf
      .map((branch) => jsonSchemaToTsType(branch, indent))
      .join(" | ");
  }

  if (schema.allOf && schema.allOf.length > 0) {
    return schema.allOf
      .map((branch) => `(${jsonSchemaToTsType(branch, indent)})`)
      .join(" & ");
  }

  if (Array.isArray(schema.type)) {
    const branches = schema.type.map((t) =>
      jsonSchemaToTsType({ ...schema, type: t }, indent),
    );
    return [...new Set(branches)].join(" | ");
  }

  switch (schema.type) {
    case "string":
      return schema.format === "binary" ? "Blob | File" : "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      if (schema.prefixItems && schema.prefixItems.length > 0) {
        const tupleEls = schema.prefixItems.map((el) =>
          jsonSchemaToTsType(el, indent),
        );
        if (schema.items) {
          tupleEls.push(`...(${jsonSchemaToTsType(schema.items, indent)})[]`);
        }
        return `[${tupleEls.join(", ")}]`;
      }
      if (schema.items) {
        const itemType = jsonSchemaToTsType(schema.items, indent);
        const needsParens =
          itemType.includes("|") || itemType.includes("&");
        return needsParens ? `Array<${itemType}>` : `${itemType}[]`;
      }
      return "unknown[]";
    }
    case "object": {
      const props = schema.properties ? Object.entries(schema.properties) : [];
      const requiredSet = new Set(schema.required ?? []);
      const hasAdditional =
        schema.additionalProperties !== undefined &&
        schema.additionalProperties !== false;

      if (props.length === 0) {
        if (typeof schema.additionalProperties === "object") {
          return `Record<string, ${jsonSchemaToTsType(schema.additionalProperties, indent)}>`;
        }
        return "Record<string, unknown>";
      }

      const pad = " ".repeat(indent + 2);
      const closePad = " ".repeat(indent);
      const lines = props.map(([key, propSchema]) => {
        const opt = requiredSet.has(key) ? "" : "?";
        const tsType = jsonSchemaToTsType(propSchema, indent + 2);
        return `${pad}readonly ${formatPropKey(key)}${opt}: ${tsType};`;
      });
      if (hasAdditional) {
        const addType =
          typeof schema.additionalProperties === "object"
            ? jsonSchemaToTsType(schema.additionalProperties, indent + 2)
            : "unknown";
        lines.push(`${pad}readonly [key: string]: ${addType};`);
      }
      return `{\n${lines.join("\n")}\n${closePad}}`;
    }
    default:
      return "unknown";
  }
}

function extractUrlPathParamNames(routePath: string): string[] {
  const names: string[] = [];
  for (const seg of routePath.split("/")) {
    if (seg.startsWith(":") && seg.length > 1) {
      names.push(seg.slice(1));
    } else if (seg.startsWith("*")) {
      names.push(seg.slice(1) || "path");
    }
  }
  return names;
}

function collectRouteErrorTypes(route: ExtractedRouteMetadata): string {
  const entries = new Map<string, { status: number; code: string }>();

  for (const hint of route.errorHints) {
    entries.set(`${hint.status}:${hint.code}`, {
      status: hint.status,
      code: hint.code,
    });
  }

  const hasPathParams = route.params.some((p) => p.in === "path");
  const hasQueryParams = route.params.some((p) => p.in === "query");
  if (route.body || hasQueryParams || hasPathParams) {
    if (![...entries.values()].some((e) => e.status === 400)) {
      entries.set("400:BAD_REQUEST", { status: 400, code: "BAD_REQUEST" });
    }
  }
  if (hasPathParams && ![...entries.values()].some((e) => e.status === 404)) {
    entries.set("404:NOT_FOUND", { status: 404, code: "NOT_FOUND" });
  }
  if (route.body?.contentType === "multipart/form-data") {
    if (![...entries.values()].some((e) => e.status === 413)) {
      entries.set("413:PAYLOAD_TOO_LARGE", {
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
      });
    }
    if (![...entries.values()].some((e) => e.status === 415)) {
      entries.set("415:UNSUPPORTED_MEDIA_TYPE", {
        status: 415,
        code: "UNSUPPORTED_MEDIA_TYPE",
      });
    }
  }
  if (![...entries.values()].some((e) => e.status === 500)) {
    entries.set("500:INTERNAL_SERVER_ERROR", {
      status: 500,
      code: "INTERNAL_SERVER_ERROR",
    });
  }

  return [...entries.values()]
    .sort((a, b) => a.status - b.status || a.code.localeCompare(b.code))
    .map((e) => `ApiError<${e.status}, ${JSON.stringify(e.code)}>`)
    .join(" | ");
}

function resolveSuccessResponse(route: ExtractedRouteMetadata): {
  readonly returnType: string;
  readonly responseMode: "void" | "json" | "text" | "stream";
} {
  const success =
    route.responses.find((r) => r.status >= 200 && r.status < 300) ??
    route.responses[0];

  if (!success || success.status === 204 || !success.contentType) {
    return { returnType: "void", responseMode: "void" };
  }
  if (success.contentType === "text/event-stream") {
    return { returnType: "Response", responseMode: "stream" };
  }
  if (success.contentType.startsWith("text/")) {
    return { returnType: "string", responseMode: "text" };
  }
  return {
    returnType: jsonSchemaToTsType(success.schema, 4),
    responseMode: "json",
  };
}

/**
 * Generates a zero-dependency, end-to-end typed Fetch SDK TypeScript module
 * directly from Modwire's `.modwire/metadata.json` (`ExtractedAppMetadata`).
 */
export function generateClientCode(
  metadata: ExtractedAppMetadata,
  options: ClientGeneratorOptions = {},
): string {
  const factoryName =
    options.factoryName && VALID_IDENT_RE.test(options.factoryName)
      ? options.factoryName
      : "createClient";
  const clientTypeName =
    options.clientTypeName && VALID_IDENT_RE.test(options.clientTypeName)
      ? options.clientTypeName
      : "ModwireClient";

  const lines: string[] = [
    "// Auto-generated by `modwire client` — do not edit manually.",
    "// Zero-dependency typed Fetch SDK generated from `.modwire/metadata.json`.",
    "",
    "export interface FrameworkErrorBody {",
    "  readonly status: number;",
    "  readonly code: string;",
    "  readonly message: string;",
    "  readonly details: unknown;",
    "}",
    "",
    "export class ApiError<",
    "  Status extends number = number,",
    "  Code extends string = string,",
    "> extends Error {",
    "  readonly status: Status;",
    "  readonly code: Code;",
    "  readonly details: unknown;",
    "  readonly body: FrameworkErrorBody | null;",
    "  readonly response: Response;",
    "",
    "  constructor(",
    "    status: Status,",
    "    code: Code,",
    "    message: string,",
    "    details: unknown,",
    "    body: FrameworkErrorBody | null,",
    "    response: Response,",
    "  ) {",
    "    super(message);",
    '    this.name = "ApiError";',
    "    this.status = status;",
    "    this.code = code;",
    "    this.details = details;",
    "    this.body = body;",
    "    this.response = response;",
    "  }",
    "}",
    "",
    "export type FetchLike = (input: Request) => Promise<Response>;",
    "export type HeaderMap = Readonly<Record<string, string | undefined>>;",
    "",
    "export interface ClientOptions {",
    "  readonly baseUrl: string;",
    "  readonly fetch?: FetchLike;",
    "  readonly headers?: HeaderMap | (() => HeaderMap | Promise<HeaderMap>);",
    '  readonly credentials?: NonNullable<Parameters<typeof globalThis.fetch>[1]>["credentials"];',
    "  readonly onRequest?: (",
    "    request: Request,",
    "  ) => Request | void | Promise<Request | void>;",
    "  readonly onResponse?: (response: Response) => void | Promise<void>;",
    "}",
    "",
    "export interface RequestOptions {",
    "  readonly signal?: AbortSignal;",
    '  readonly credentials?: NonNullable<Parameters<typeof globalThis.fetch>[1]>["credentials"];',
    "  readonly headers?: HeaderMap;",
    "}",
    "",
  ];

  // 1. Emit named component schemas
  const schemaEntries = Object.entries(metadata.schemas);
  if (schemaEntries.length > 0) {
    lines.push("// --- Component Schemas ---", "");
    for (const [name, schema] of schemaEntries) {
      if (!VALID_IDENT_RE.test(name)) continue;
      lines.push(`export type ${name} = ${jsonSchemaToTsType(schema, 0)};`, "");
    }
  }

  // 2. Group routes by controller
  const groups = new Map<
    string,
    Array<{
      readonly methodName: string;
      readonly errorTypeName: string;
      readonly route: ExtractedRouteMetadata;
    }>
  >();

  const usedGroupNames = new Map<string, string>(); // controllerName -> groupKey

  for (const route of metadata.routes) {
    let groupKey = usedGroupNames.get(route.controller);
    if (!groupKey) {
      const base = controllerToGroupName(route.controller);
      groupKey = base;
      let suffix = 2;
      while (groups.has(groupKey)) {
        groupKey = `${base}${suffix++}`;
      }
      usedGroupNames.set(route.controller, groupKey);
    }

    let list = groups.get(groupKey);
    if (!list) {
      list = [];
      groups.set(groupKey, list);
    }

    const rawMethod = VALID_IDENT_RE.test(route.handler)
      ? route.handler
      : toCamelCase(route.handler);
    let methodName = rawMethod;
    let mSuffix = 2;
    while (list.some((item) => item.methodName === methodName)) {
      methodName = `${rawMethod}${mSuffix++}`;
    }

    const errorTypeName = `${toPascalCase(groupKey)}${toPascalCase(methodName)}Error`;
    list.push({ methodName, errorTypeName, route });
  }

  // 3. Emit per-route error union types
  if (metadata.routes.length > 0) {
    lines.push("// --- Per-Route Error Types ---", "");
    for (const entries of groups.values()) {
      for (const { errorTypeName, route } of entries) {
        lines.push(
          `export type ${errorTypeName} = ${collectRouteErrorTypes(route)};`,
        );
      }
    }
    lines.push("");
  }

  // 4. Emit client runtime helpers
  lines.push(
    "// --- Runtime Helpers ---",
    "",
    "function interpolatePath(",
    "  template: string,",
    "  params?: Readonly<Record<string, unknown>>,",
    "): string {",
    "  if (!params) return template;",
    '  return template.split("/").map((seg) => {',
    '    if (seg.startsWith(":")) {',
    "      const val = params[seg.slice(1)];",
    '      return encodeURIComponent(val === undefined ? "" : String(val));',
    "    }",
    '    if (seg.startsWith("*")) {',
    '      const key = seg.slice(1) || "path";',
    "      const val = params[key];",
    '      return String(val ?? "").split("/").map(encodeURIComponent).join("/");',
    "    }",
    "    return seg;",
    '  }).join("/");',
    "}",
    "",
    "function appendQuery(",
    "  url: URL,",
    "  query?: Readonly<Record<string, unknown>>,",
    "): void {",
    "  if (!query) return;",
    "  for (const [key, value] of Object.entries(query)) {",
    "    if (value === undefined) continue;",
    "    if (Array.isArray(value)) {",
    "      for (const item of value) {",
    "        if (item !== undefined) url.searchParams.append(key, String(item));",
    "      }",
    "    } else {",
    "      url.searchParams.append(key, String(value));",
    "    }",
    "  }",
    "}",
    "",
    "function toFormData(body: unknown): FormData {",
    "  if (body instanceof FormData) return body;",
    "  const form = new FormData();",
    '  if (body && typeof body === "object") {',
    "    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {",
    "      if (value === undefined) continue;",
    "      if (Array.isArray(value)) {",
    "        for (const item of value) {",
    "          if (item === undefined) continue;",
    "          form.append(key, item instanceof Blob ? item : String(item));",
    "        }",
    "      } else {",
    "        form.append(key, value instanceof Blob ? value : String(value));",
    "      }",
    "    }",
    "  }",
    "  return form;",
    "}",
    "",
  );

  // 5. Emit typed client interface & factory
  const interfaceLines: string[] = [`export interface ${clientTypeName} {`];
  const factoryLines: string[] = [
    `export function ${factoryName}(options: ClientOptions): ${clientTypeName} {`,
    "  const baseUrl = options.baseUrl.replace(/\\/+$/, \"\");",
    "  const fetchImpl: FetchLike =",
    "    options.fetch ?? ((req) => globalThis.fetch(req));",
    "",
    "  async function execute<T>(config: {",
    "    readonly method: string;",
    "    readonly path: string;",
    "    readonly params?: Readonly<Record<string, unknown>>;",
    "    readonly query?: Readonly<Record<string, unknown>>;",
    "    readonly headers?: HeaderMap;",
    "    readonly body?: unknown;",
    '    readonly bodyMode?: "json" | "multipart" | "text";',
    '    readonly responseMode: "void" | "json" | "text" | "stream";',
    "    readonly signal?: AbortSignal;",
    '    readonly credentials?: RequestOptions["credentials"];',
    "  }): Promise<T> {",
    "    const resolvedPath = interpolatePath(config.path, config.params);",
    "    const url = new URL(`${baseUrl}${resolvedPath}`);",
    "    appendQuery(url, config.query);",
    "",
    "    const headers = new Headers();",
    "    const baseHeaders =",
    '      typeof options.headers === "function"',
    "        ? await options.headers()",
    "        : options.headers;",
    "    if (baseHeaders) {",
    "      for (const [k, v] of Object.entries(baseHeaders)) {",
    "        if (v !== undefined) headers.set(k, v);",
    "      }",
    "    }",
    "    if (config.headers) {",
    "      for (const [k, v] of Object.entries(config.headers)) {",
    "        if (v !== undefined) headers.set(k, v);",
    "      }",
    "    }",
    "",
    "    let requestBody: FormData | string | undefined;",
    "    if (config.body !== undefined) {",
    '      if (config.bodyMode === "multipart") {',
    "        requestBody = toFormData(config.body);",
    '      } else if (config.bodyMode === "text") {',
    "        if (!headers.has(\"content-type\")) {",
    '          headers.set("content-type", "text/plain; charset=utf-8");',
    "        }",
    "        requestBody = String(config.body);",
    "      } else {",
    '        if (!headers.has("content-type")) {',
    '          headers.set("content-type", "application/json; charset=utf-8");',
    "        }",
    "        requestBody = JSON.stringify(config.body);",
    "      }",
    "    }",
    "",
    "    const credentials = config.credentials ?? options.credentials;",
    "    let req = new Request(url.toString(), {",
    "      method: config.method,",
    "      headers,",
    "      ...(requestBody !== undefined ? { body: requestBody } : {}),",
    "      ...(config.signal ? { signal: config.signal } : {}),",
    "      ...(credentials ? { credentials } : {}),",
    "    });",
    "",
    "    if (options.onRequest) {",
    "      const modified = await options.onRequest(req);",
    "      if (modified instanceof Request) req = modified;",
    "    }",
    "",
    "    const res = await fetchImpl(req);",
    "    if (options.onResponse) {",
    "      await options.onResponse(res);",
    "    }",
    "",
    "    if (!res.ok) {",
    "      let errBody: FrameworkErrorBody | null = null;",
    "      try {",
    "        const parsed = (await res.json()) as Partial<FrameworkErrorBody>;",
    '        if (parsed && typeof parsed.code === "string" && typeof parsed.message === "string") {',
    "          errBody = {",
    "            status: typeof parsed.status === \"number\" ? parsed.status : res.status,",
    "            code: parsed.code,",
    "            message: parsed.message,",
    "            details: parsed.details ?? null,",
    "          };",
    "        }",
    "      } catch {",
    "        // Non-JSON error response",
    "      }",
    "      throw new ApiError(",
    "        res.status,",
    '        errBody?.code ?? "HTTP_ERROR",',
    "        errBody?.message ?? (res.statusText || `HTTP ${res.status}`),",
    "        errBody?.details ?? null,",
    "        errBody,",
    "        res,",
    "      );",
    "    }",
    "",
    '    if (config.responseMode === "void" || res.status === 204) {',
    "      return undefined as T;",
    "    }",
    '    if (config.responseMode === "stream") {',
    "      return res as T;",
    "    }",
    '    if (config.responseMode === "text") {',
    "      return (await res.text()) as T;",
    "    }",
    "    return (await res.json()) as T;",
    "  }",
    "",
    "  return {",
  ];

  for (const [groupKey, entries] of groups.entries()) {
    interfaceLines.push(`  readonly ${formatPropKey(groupKey)}: {`);
    factoryLines.push(`    ${formatPropKey(groupKey)}: {`);

    for (const { methodName, route } of entries) {
      const pathParams = route.params.filter((p) => p.in === "path");
      const urlParamNames = extractUrlPathParamNames(route.path);
      const pathParamMap = new Map(pathParams.map((p) => [p.name, p]));
      for (const name of urlParamNames) {
        if (!pathParamMap.has(name)) {
          pathParamMap.set(name, {
            index: -1,
            in: "path",
            name,
            required: true,
            schema: { type: "string" },
          });
        }
      }

      const queryParams = route.params.filter((p) => p.in === "query");
      const headerParams = route.params.filter((p) => p.in === "header");

      const optFields: string[] = [];
      let hasRequiredField = false;

      if (pathParamMap.size > 0) {
        hasRequiredField = true;
        const propLines = [...pathParamMap.values()].map(
          (p) =>
            `readonly ${formatPropKey(p.name)}: ${jsonSchemaToTsType(p.schema, 6)};`,
        );
        optFields.push(`readonly params: { ${propLines.join(" ")} };`);
      }

      if (queryParams.length > 0) {
        const anyQueryReq = queryParams.some((p) => p.required);
        if (anyQueryReq) hasRequiredField = true;
        const propLines = queryParams.map(
          (p) =>
            `readonly ${formatPropKey(p.name)}${p.required ? "" : "?"}: ${jsonSchemaToTsType(p.schema, 6)};`,
        );
        optFields.push(
          `readonly query${anyQueryReq ? "" : "?"}: { ${propLines.join(" ")} };`,
        );
      }

      if (headerParams.length > 0) {
        const anyHeaderReq = headerParams.some((p) => p.required);
        if (anyHeaderReq) hasRequiredField = true;
        const propLines = headerParams.map(
          (p) =>
            `readonly ${formatPropKey(p.name)}${p.required ? "" : "?"}: ${jsonSchemaToTsType(p.schema, 6)};`,
        );
        optFields.push(
          `readonly headers${anyHeaderReq ? "" : "?"}: { ${propLines.join(" ")} } & HeaderMap;`,
        );
      }

      let bodyMode: "json" | "multipart" | "text" | undefined;
      if (route.body) {
        if (route.body.required) hasRequiredField = true;
        if (route.body.contentType === "multipart/form-data") {
          bodyMode = "multipart";
          const tsObj = jsonSchemaToTsType(route.body.schema, 6);
          optFields.push(
            `readonly body${route.body.required ? "" : "?"}: FormData | ${tsObj};`,
          );
        } else if (route.body.contentType.startsWith("text/")) {
          bodyMode = "text";
          optFields.push(
            `readonly body${route.body.required ? "" : "?"}: string;`,
          );
        } else {
          bodyMode = "json";
          optFields.push(
            `readonly body${route.body.required ? "" : "?"}: ${jsonSchemaToTsType(route.body.schema, 6)};`,
          );
        }
      }

      const { returnType, responseMode } = resolveSuccessResponse(route);
      const argType =
        optFields.length > 0
          ? `RequestOptions & { ${optFields.join(" ")} }`
          : "RequestOptions";
      const argSig = hasRequiredField
        ? `options: ${argType}`
        : `options?: ${argType}`;

      if (route.summary) {
        interfaceLines.push(`    /** ${route.summary.replaceAll("*/", "* /")} */`);
      }
      interfaceLines.push(
        `    ${formatPropKey(methodName)}(${argSig}): Promise<${returnType}>;`,
      );

      factoryLines.push(
        `      ${formatPropKey(methodName)}(reqOptions?: Record<string, unknown>) {`,
        `        return execute<${returnType}>({`,
        `          method: ${JSON.stringify(route.method)},`,
        `          path: ${JSON.stringify(route.path)},`,
        ...(pathParamMap.size > 0
          ? ['          params: reqOptions?.params as Readonly<Record<string, unknown>> | undefined,']
          : []),
        ...(queryParams.length > 0
          ? ['          query: reqOptions?.query as Readonly<Record<string, unknown>> | undefined,']
          : []),
        '          headers: reqOptions?.headers as HeaderMap | undefined,',
        ...(bodyMode
          ? [
              "          body: reqOptions?.body,",
              `          bodyMode: ${JSON.stringify(bodyMode)},`,
            ]
          : []),
        `          responseMode: ${JSON.stringify(responseMode)},`,
        "          signal: reqOptions?.signal as AbortSignal | undefined,",
        '          credentials: reqOptions?.credentials as RequestOptions["credentials"],',
        "        });",
        "      },",
      );
    }

    interfaceLines.push("  };");
    factoryLines.push("    },");
  }

  interfaceLines.push("}", "");
  factoryLines.push("  };", "}", "");

  lines.push(...interfaceLines, ...factoryLines);
  return lines.join("\n");
}
