export type POSRecoveryRegister = { locationId: string; terminalId: string }

export function posOfflineRecoveryHref(path: string, scope: { locationId: string | null; terminalId: string | null }) {
  if (!scope.locationId || !scope.terminalId) return path

  const query = new URLSearchParams({
    recovery: "offline",
    locationId: scope.locationId,
    terminalId: scope.terminalId,
  })
  return `${path}?${query}`
}

export function readPOSRecoveryRegister(params: Record<string, string | string[] | undefined>): POSRecoveryRegister | undefined {
  const { recovery, locationId, terminalId } = params
  if (recovery !== "offline" || typeof locationId !== "string" || !locationId || typeof terminalId !== "string" || !terminalId) return
  return { locationId, terminalId }
}
