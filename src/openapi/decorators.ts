import type { Constructor } from "../core/types.ts";
import type { JsonSchema } from "./metadata.ts";

export interface ApiOperationOptions {
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
}

export interface ApiResponseOverride {
  readonly status: number;
  readonly description: string;
  readonly contentType?: string;
  readonly schema?: JsonSchema;
}

const operationStore = new WeakMap<
  Constructor,
  Map<string | symbol, ApiOperationOptions>
>();
const responseStore = new WeakMap<
  Constructor,
  Map<string | symbol, ApiResponseOverride[]>
>();

/**
 * Optional escape-hatch decorator to attach custom OpenAPI operation metadata.
 * Not required for ordinary endpoints.
 */
export function ApiOperation(options: ApiOperationOptions): MethodDecorator {
  return (target, propertyKey) => {
    const ctor = target.constructor as Constructor;
    let map = operationStore.get(ctor);
    if (!map) {
      map = new Map();
      operationStore.set(ctor, map);
    }
    map.set(propertyKey, options);
  };
}

/**
 * Optional escape-hatch decorator to override or document an explicit response
 * schema (for example, when a handler returns a dynamic `Response` object).
 */
export function ApiResponse(
  status: number,
  options: Omit<ApiResponseOverride, "status">,
): MethodDecorator {
  return (target, propertyKey) => {
    const ctor = target.constructor as Constructor;
    let map = responseStore.get(ctor);
    if (!map) {
      map = new Map();
      responseStore.set(ctor, map);
    }
    let list = map.get(propertyKey);
    if (!list) {
      list = [];
      map.set(propertyKey, list);
    }
    list.push({ status, ...options });
  };
}

export function getApiOperationMetadata(
  target: Constructor,
  handlerName: string | symbol,
): ApiOperationOptions | undefined {
  return operationStore.get(target)?.get(handlerName);
}

export function getApiResponseOverrides(
  target: Constructor,
  handlerName: string | symbol,
): readonly ApiResponseOverride[] {
  return responseStore.get(target)?.get(handlerName) ?? [];
}
