import type { AnalyzerDiagnostic } from "modwire";

export function hasErrorDiagnostics(
  diagnostics: readonly AnalyzerDiagnostic[],
): boolean {
  return diagnostics.some((d) => d.severity === "error");
}

export function formatDiagnostic(d: AnalyzerDiagnostic): string {
  const loc =
    d.file !== undefined
      ? d.line !== undefined
        ? `${d.file}:${d.line}${d.column !== undefined ? `:${d.column}` : ""}`
        : d.file
      : "<project>";
  const tag = d.severity === "error" ? "ERROR" : "WARN";
  return `[${tag}] ${d.code} (${loc}): ${d.message}`;
}

export function formatDiagnosticsReport(
  diagnostics: readonly AnalyzerDiagnostic[],
): string {
  return diagnostics.map(formatDiagnostic).join("\n");
}
