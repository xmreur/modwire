import { BadRequestError, RouteConflictError } from "../core/errors.ts";
import { normalizePath, splitSegments } from "./path.ts";

interface TreeNode<T> {
  staticChildren: Map<string, TreeNode<T>>;
  paramChild?: {
    name: string;
    node: TreeNode<T>;
  };
  wildcardChild?: {
    name: string;
    value: T;
  };
  value?: T;
}

export interface RouteMatch<T> {
  readonly value: T;
  readonly params: Record<string, string>;
}

function createNode<T>(): TreeNode<T> {
  return {
    staticChildren: new Map(),
  };
}

function safeDecodeParam(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BadRequestError("Malformed URL parameter encoding", { value: raw });
  }
}

/**
 * Internal segment radix/trie matcher.
 * Precedence: static segment > named parameter (:id) > wildcard (*path).
 */
export class RouteTree<T> {
  private readonly root: TreeNode<T> = createNode<T>();

  insert(rawPath: string, value: T, label?: string): void {
    const path = normalizePath(rawPath);
    const segments = splitSegments(path);
    let node = this.root;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;

      if (seg.startsWith("*")) {
        if (i !== segments.length - 1) {
          throw new RouteConflictError(
            `Wildcard segment "${seg}" in route "${path}" must be the last segment`,
          );
        }
        const name = seg.slice(1) || "*";
        if (node.wildcardChild) {
          throw new RouteConflictError(
            `Duplicate wildcard route "${label ?? path}"`,
          );
        }
        node.wildcardChild = { name, value };
        return;
      }

      if (seg.startsWith(":")) {
        const name = seg.slice(1);
        if (!name) {
          throw new RouteConflictError(
            `Empty parameter name in route "${path}"`,
          );
        }
        if (node.paramChild) {
          if (node.paramChild.name !== name) {
            throw new RouteConflictError(
              `Conflicting parameter names ":${node.paramChild.name}" and ":${name}" at route "${label ?? path}"`,
            );
          }
          node = node.paramChild.node;
        } else {
          const next = createNode<T>();
          node.paramChild = { name, node: next };
          node = next;
        }
        continue;
      }

      let next = node.staticChildren.get(seg);
      if (!next) {
        next = createNode<T>();
        node.staticChildren.set(seg, next);
      }
      node = next;
    }

    if (node.value !== undefined) {
      throw new RouteConflictError(`Duplicate route registered: "${label ?? path}"`);
    }
    node.value = value;
  }

  match(pathname: string): RouteMatch<T> | null {
    const segments = splitSegments(pathname);
    const params: Record<string, string> = {};
    const matched = this.matchNode(this.root, segments, 0, params);
    if (matched === undefined) {
      return null;
    }
    return { value: matched, params };
  }

  private matchNode(
    node: TreeNode<T>,
    segments: readonly string[],
    index: number,
    params: Record<string, string>,
  ): T | undefined {
    if (index === segments.length) {
      return node.value;
    }

    const seg = segments[index]!;

    // 1. Static match (highest precedence)
    const staticChild = node.staticChildren.get(seg);
    if (staticChild) {
      const found = this.matchNode(staticChild, segments, index + 1, params);
      if (found !== undefined) return found;
    }

    // 2. Named parameter match
    if (node.paramChild) {
      const { name, node: paramNode } = node.paramChild;
      const decoded = safeDecodeParam(seg);
      params[name] = decoded;
      const found = this.matchNode(paramNode, segments, index + 1, params);
      if (found !== undefined) return found;
      delete params[name];
    }

    // 3. Wildcard match (lowest precedence)
    if (node.wildcardChild) {
      const remaining = segments.slice(index).map(safeDecodeParam).join("/");
      params[node.wildcardChild.name] = remaining;
      return node.wildcardChild.value;
    }

    return undefined;
  }
}
