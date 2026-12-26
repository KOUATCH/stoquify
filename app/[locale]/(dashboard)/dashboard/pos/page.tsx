import { routeByKey, withPosSurfaceAccess } from "./pos-route-access"

import ProfessionalPOSSystem from "@/components/pos/ProfessionalPOSSystem"
import { readPOSRecoveryRegister } from "@/lib/pos/offline-recovery-navigation"

export default async function POSPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  const surface = routeByKey("pos-dashboard")

  if (!surface) {
    throw new Error("Missing pos route surface definition: pos-dashboard")
  }

  return withPosSurfaceAccess({
    params,
    surface,
    onAllowed: async () => <ProfessionalPOSSystem recoveryRegister={readPOSRecoveryRegister((await searchParams) ?? {})} />,
  })
}
