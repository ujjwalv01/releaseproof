/**
 * A failure of the tool or its environment (network, registry, Docker…), as opposed to a
 * verdict about the package. The CLI maps it to exit code 2.
 */
export class ToolError extends Error {
  override readonly name = "ToolError";
}

/**
 * The caller stopped the check (Ctrl+C, a cancelled workflow run). It says nothing about the
 * package and is not a failure of the tool, so it never becomes a verdict or a report.
 */
export class AbortedError extends Error {
  override readonly name = "AbortedError";
  constructor() {
    super("the check was interrupted");
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
