import path from "node:path";

export interface GeneratedNames {
  readonly raw: string;
  readonly kebab: string;
  readonly pascal: string;
  readonly camel: string;
  readonly singularKebab: string;
  readonly singularPascal: string;
  readonly singularCamel: string;
  readonly pluralKebab: string;
  readonly dirPath: string;
}

export function toKebabCase(input: string): string {
  return input
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

export function toPascalCase(input: string): string {
  return toKebabCase(input)
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

export function toCamelCase(input: string): string {
  const pascal = toPascalCase(input);
  return pascal ? pascal.charAt(0).toLowerCase() + pascal.slice(1) : "";
}

export function toSingular(kebab: string): string {
  if (kebab.endsWith("ies") && kebab.length > 3) {
    return `${kebab.slice(0, -3)}y`;
  }
  if (
    kebab.endsWith("ses") ||
    kebab.endsWith("xes") ||
    kebab.endsWith("zes") ||
    kebab.endsWith("ches") ||
    kebab.endsWith("shes")
  ) {
    return kebab.slice(0, -2);
  }
  if (kebab.endsWith("s") && !kebab.endsWith("ss") && kebab.length > 1) {
    return kebab.slice(0, -1);
  }
  return kebab;
}

export function toPlural(kebab: string): string {
  if (kebab.endsWith("s") || kebab.endsWith("x") || kebab.endsWith("z") || kebab.endsWith("ch") || kebab.endsWith("sh")) {
    return `${kebab}es`;
  }
  if (kebab.endsWith("y") && kebab.length > 1 && !/[aeiou]y$/.test(kebab)) {
    return `${kebab.slice(0, -1)}ies`;
  }
  return `${kebab}s`;
}

export function resolveTargetNames(
  rawInput: string,
  baseDir: string,
  flat: boolean,
): GeneratedNames {
  const cleaned = rawInput.replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/").filter(Boolean);
  const leaf = parts[parts.length - 1] ?? cleaned;
  const subDirParts = parts.slice(0, -1);

  const kebab = toKebabCase(leaf);
  const pascal = toPascalCase(kebab);
  const camel = toCamelCase(kebab);

  const singularKebab = toSingular(kebab);
  const singularPascal = toPascalCase(singularKebab);
  const singularCamel = toCamelCase(singularKebab);
  const pluralKebab = kebab === singularKebab ? toPlural(kebab) : kebab;

  const dirPath = flat
    ? path.join(baseDir, ...subDirParts)
    : path.join(baseDir, ...subDirParts, kebab);

  return {
    raw: leaf,
    kebab,
    pascal,
    camel,
    singularKebab,
    singularPascal,
    singularCamel,
    pluralKebab,
    dirPath,
  };
}
