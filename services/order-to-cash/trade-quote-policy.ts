import "server-only"
import { normalizeTrustedOrigin } from "@/lib/security/trusted-origins"

export function quoteResponseOrigin() {
  const configured = process.env.STOQUIFY_QUOTE_ORIGIN
  const origin = normalizeTrustedOrigin(configured)
  return process.env.STOQUIFY_TRANSFORMATION_ENABLED === "1" &&
    process.env.STOQUIFY_QUOTE_VERIFICATION === "in_person" &&
    origin?.startsWith("https://") && configured === origin ? origin : null
}
