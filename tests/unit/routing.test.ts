import { describe, expect, test } from "bun:test";
import { BadRequestError, RouteConflictError } from "../../src/index.ts";
import { RouteTree } from "../../src/routing/matcher.ts";
import { normalizePath } from "../../src/routing/path.ts";

describe("Internal Routing", () => {
  test("normalizePath handles slashes and empty parts", () => {
    expect(normalizePath()).toBe("/");
    expect(normalizePath("/", "/")).toBe("/");
    expect(normalizePath("/api/v1/", "/users/", "/:id/")).toBe(
      "/api/v1/users/:id",
    );
    expect(normalizePath("api", "//v1//", "items")).toBe("/api/v1/items");
  });

  test("matches static, param, and wildcard routes with correct precedence", () => {
    const tree = new RouteTree<string>();
    tree.insert("/users/*rest", "wildcard");
    tree.insert("/users/:id", "param");
    tree.insert("/users/me", "static");
    tree.insert("/users/:id/posts/:postId", "nested");

    expect(tree.match("/users/me")).toEqual({ value: "static", params: {} });
    expect(tree.match("/users/42")).toEqual({
      value: "param",
      params: { id: "42" },
    });
    expect(tree.match("/users/42/posts/99")).toEqual({
      value: "nested",
      params: { id: "42", postId: "99" },
    });
    expect(tree.match("/users/a/b/c")).toEqual({
      value: "wildcard",
      params: { rest: "a/b/c" },
    });
    expect(tree.match("/unknown")).toBeNull();
  });

  test("decodes URL-encoded params and throws BadRequestError on malformed encoding", () => {
    const tree = new RouteTree<string>();
    tree.insert("/search/:term", "search");

    expect(tree.match("/search/hello%20world")).toEqual({
      value: "search",
      params: { term: "hello world" },
    });

    expect(() => tree.match("/search/%E0%A4%A")).toThrow(BadRequestError);
  });

  test("detects duplicate routes, conflicting param names, and non-terminal wildcards", () => {
    const tree = new RouteTree<string>();
    tree.insert("/users/:id", "first");

    expect(() => tree.insert("/users/:id", "second")).toThrow(RouteConflictError);
    expect(() => tree.insert("/users/:userId/posts", "conflict")).toThrow(
      RouteConflictError,
    );
    expect(() => tree.insert("/files/*path/meta", "bad-wildcard")).toThrow(
      RouteConflictError,
    );
  });
});
