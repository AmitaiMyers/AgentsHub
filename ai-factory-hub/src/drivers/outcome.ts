export type DriverOutcome =
  | { status: "OK"; text: string; costUsd: number }
  /** cooldownMinutes is null when the provider did not say when the limit resets. */
  | { status: "RATE_LIMITED"; cooldownMinutes: number | null; detail: string }
  /** The connector itself is broken (missing binary, bad key, outage). The router moves on. */
  | { status: "FAILED"; detail: string; costUsd: number };

export function failed(detail: string, costUsd = 0): DriverOutcome {
  return { status: "FAILED", detail: detail.slice(0, 2000), costUsd };
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}
