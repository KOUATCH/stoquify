import { NextResponse } from "next/server"
import { z } from "zod"
import { requireSession } from "@/lib/security/auth-session"
import { downloadSupplierInvoicePdf } from "@/services/purchasing/invoice-capture-intake"

export const runtime = "nodejs"

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { claims } = await requireSession()
    const id = z.string().uuid().parse((await params).id)
    const bytes = await downloadSupplierInvoicePdf({ organizationId: claims.tenantId, actorId: claims.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }, id)
    return new Response(new Uint8Array(bytes), { headers: { ...headers, "Content-Type": "application/pdf", "Content-Disposition": "attachment; filename=invoice.pdf" } })
  } catch {
    return NextResponse.json({ success: false, error: "Invoice document is unavailable." }, { status: 404, headers })
  }
}
