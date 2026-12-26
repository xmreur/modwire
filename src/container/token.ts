import type { AbstractConstructor, Constructor } from "../core/types.ts";

/**
 * Strongly typed opaque injection token that preserves its value type `T`
 * without requiring runtime casts.
 */
export class Token<T = unknown> {
  readonly description: string;
  declare readonly __type: T;

  constructor(description: string) {
    this.description = description;
  }

  toString(): string {
    return `Token(${this.description})`;
  }
}

export type InjectionToken<T = unknown> =
  | Constructor<T>
  | AbstractConstructor<T>
  | Token<T>
  | string
  | symbol;

export function createToken<T>(description: string): Token<T> {
  return new Token<T>(description);
}

export function formatToken(token: InjectionToken): string {
  if (token instanceof Token) {
    return token.toString();
  }
  if (typeof token === "function") {
    return token.name || "<anonymous class>";
  }
  if (typeof token === "symbol") {
    return token.toString();
  }
  return JSON.stringify(token);
}
