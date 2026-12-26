export interface OpenApiDocsConfig {
  readonly path?: string;
  readonly title?: string;
  readonly theme?: string;
  readonly cdnUrl?: string;
}

export type OpenApiDocsOption = boolean | string | OpenApiDocsConfig;

export interface ResolvedDocsConfig {
  readonly enabled: boolean;
  readonly path: string;
  readonly html: string;
}

const DEFAULT_SCALAR_CDN = "https://cdn.jsdelivr.net/npm/@scalar/api-reference";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderScalarHtml(options: {
  specUrl: string;
  title?: string;
  theme?: string;
  cdnUrl?: string;
}): string {
  const title = escapeHtml(options.title ?? "API Reference");
  const specUrl = escapeHtml(options.specUrl);
  const cdnUrl = escapeHtml(options.cdnUrl ?? DEFAULT_SCALAR_CDN);
  const configJson = JSON.stringify({ theme: options.theme ?? "kepler" });

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
  </head>
  <body>
    <script
      id="api-reference"
      data-url="${specUrl}"
      data-configuration='${configJson}'
    ></script>
    <script src="${cdnUrl}"></script>
  </body>
</html>
`;
}

export function resolveDocsConfig(
  docs: OpenApiDocsOption | undefined,
  specUrl: string,
  defaultTitle?: string,
): ResolvedDocsConfig | undefined {
  if (!docs) return undefined;

  if (docs === true) {
    return {
      enabled: true,
      path: "/docs",
      html: renderScalarHtml({
        specUrl,
        title: defaultTitle ? `${defaultTitle} — Reference` : "API Reference",
      }),
    };
  }

  if (typeof docs === "string") {
    const normalized = docs.startsWith("/") ? docs : `/${docs}`;
    return {
      enabled: true,
      path: normalized,
      html: renderScalarHtml({
        specUrl,
        title: defaultTitle ? `${defaultTitle} — Reference` : "API Reference",
      }),
    };
  }

  const rawPath = docs.path ?? "/docs";
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return {
    enabled: true,
    path: normalized,
    html: renderScalarHtml({
      specUrl,
      title:
        docs.title ??
        (defaultTitle ? `${defaultTitle} — Reference` : "API Reference"),
      theme: docs.theme,
      cdnUrl: docs.cdnUrl,
    }),
  };
}
