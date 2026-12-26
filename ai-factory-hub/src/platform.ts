/** Restate has no Windows build, and the guardrail's path rules are written for POSIX paths. */
export function requireSupportedPlatform(platform: NodeJS.Platform): void {
  if (platform === "win32")
    throw new Error("AI Factory Hub does not run directly on Windows. Run it inside WSL: see 'Windows' in README.md.");
}
