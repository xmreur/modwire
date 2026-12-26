export type ProviderScope = "singleton" | "request" | "transient";

export const ProviderScopes = {
  SINGLETON: "singleton",
  REQUEST: "request",
  TRANSIENT: "transient",
} as const satisfies Record<string, ProviderScope>;

export function isValidScope(value: unknown): value is ProviderScope {
  return value === "singleton" || value === "request" || value === "transient";
}
