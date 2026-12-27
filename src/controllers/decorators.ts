import { MetadataRegistry, type ParamKind } from "../core/metadata.ts";
import type { Constructor, HttpMethod, StandardSchemaV1 } from "../core/types.ts";

function createRouteDecorator(method: HttpMethod) {
  return (path = "/"): MethodDecorator => {
    return (target, propertyKey) => {
      MetadataRegistry.addRoute(
        target.constructor as Constructor,
        propertyKey,
        method,
        path,
      );
    };
  };
}

export const Get = createRouteDecorator("GET");
export const Post = createRouteDecorator("POST");
export const Put = createRouteDecorator("PUT");
export const Patch = createRouteDecorator("PATCH");
export const Delete = createRouteDecorator("DELETE");
export const Options = createRouteDecorator("OPTIONS");
export const Head = createRouteDecorator("HEAD");

export function HttpCode(statusCode: number): MethodDecorator {
  return (target, propertyKey) => {
    MetadataRegistry.setRouteHttpCode(
      target.constructor as Constructor,
      propertyKey,
      statusCode,
    );
  };
}

export function Header(name: string, value: string): MethodDecorator {
  return (target, propertyKey) => {
    MetadataRegistry.addRouteHeader(
      target.constructor as Constructor,
      propertyKey,
      name,
      value,
    );
  };
}

/**
 * Overrides the app-level `maxBodyBytes` limit for a specific route handler.
 * Pass `Infinity` to disable the limit for this route.
 */
export function BodyLimit(maxBodyBytes: number): MethodDecorator {
  return (target, propertyKey) => {
    MetadataRegistry.setRouteBodyLimit(
      target.constructor as Constructor,
      propertyKey,
      maxBodyBytes,
    );
  };
}

function createParamDecorator(
  kind: ParamKind,
  key?: string,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey === undefined) {
      throw new Error(`@${kind}() can only be applied to controller method parameters`);
    }
    MetadataRegistry.addParam(target.constructor as Constructor, propertyKey, {
      index: parameterIndex,
      kind,
      key,
      schema,
    });
  };
}

function resolveKeyAndSchema(
  nameOrSchema?: string | StandardSchemaV1,
  maybeSchema?: StandardSchemaV1,
  lowercaseKey = false,
): { key?: string; schema?: StandardSchemaV1 } {
  if (typeof nameOrSchema === "string") {
    return {
      key: lowercaseKey ? nameOrSchema.toLowerCase() : nameOrSchema,
      schema: maybeSchema,
    };
  }
  return {
    key: undefined,
    schema: nameOrSchema ?? maybeSchema,
  };
}

export function Param(schema: StandardSchemaV1): ParameterDecorator;
export function Param(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Param(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema);
  return createParamDecorator("param", resolved.key, resolved.schema);
}

export function Query(schema: StandardSchemaV1): ParameterDecorator;
export function Query(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Query(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema);
  return createParamDecorator("query", resolved.key, resolved.schema);
}

export function Body(schema?: StandardSchemaV1): ParameterDecorator {
  return createParamDecorator("body", undefined, schema);
}

export function Headers(schema: StandardSchemaV1): ParameterDecorator;
export function Headers(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Headers(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema, true);
  return createParamDecorator("headers", resolved.key, resolved.schema);
}

export function Cookies(schema: StandardSchemaV1): ParameterDecorator;
export function Cookies(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Cookies(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema);
  return createParamDecorator("cookies", resolved.key, resolved.schema);
}

export function Ctx(): ParameterDecorator {
  return createParamDecorator("context");
}

export function Req(): ParameterDecorator {
  return createParamDecorator("request");
}
