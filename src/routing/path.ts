/**
 * Joins and normalizes URL path segments into a canonical path:
 * - Always starts with `/`
 * - Collapses consecutive slashes
 * - Strips trailing slash (except for root `/`)
 */
export function normalizePath(...parts: readonly (string | undefined)[]): string {
  const segments: string[] = [];

  for (const part of parts) {
    if (!part) continue;
    for (const seg of part.split("/")) {
      if (seg.length > 0) {
        segments.push(seg);
      }
    }
  }

  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

export function splitSegments(pathname: string): string[] {
  if (pathname === "/" || pathname === "") {
    return [];
  }
  const segments: string[] = [];
  let start = pathname.charCodeAt(0) === 47 ? 1 : 0; // '/'
  const len = pathname.length;
  const end = len > 1 && pathname.charCodeAt(len - 1) === 47 ? len - 1 : len;

  for (let i = start; i <= end; i++) {
    if (i === end || pathname.charCodeAt(i) === 47) {
      if (i > start) {
        segments.push(pathname.slice(start, i));
      }
      start = i + 1;
    }
  }

  return segments;
}
