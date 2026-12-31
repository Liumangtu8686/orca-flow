/** How long the CLI supervisor waits before it kills the child. Returns null when no timeout is armed. */
export function resolveCliKillDelayMs(args: {
  nowMs: number
  turnTimeoutMs: number
  hardDeadlineMs?: number | null
  armTurnTimeout: boolean
}): number | null {
  const remainingHardMs =
    args.hardDeadlineMs != null ? Math.max(1000, args.hardDeadlineMs - args.nowMs) : null
  if (!args.armTurnTimeout) {
    return remainingHardMs
  }
  return remainingHardMs !== null
    ? Math.min(args.turnTimeoutMs, remainingHardMs)
    : args.turnTimeoutMs
}
