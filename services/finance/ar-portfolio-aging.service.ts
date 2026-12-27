import "server-only"
import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { openItemsScopeSchema, type OpenItemsDashboard, type OpenItemsRow } from "./open-items-dashboard.contract"
import { arPortfolioPageSql, arPortfolioTotalsSql, arSalesPositionSql, type ARPortfolioSelection } from "./ar-portfolio-aging.sql"

type Tx = Prisma.TransactionClient
type Totals = Pick<OpenItemsDashboard, "sourceDocumentCount" | "availableCurrencies" | "currencies" | "queueCounts"> & {
  invalid: boolean; invalidCurrency: boolean; filtered: number; digest: string
}

/** Enrollment survives a rollback of the pilot switch. A portfolio beyond the legacy ceiling retains its complete reader. */
export async function useCompleteARPortfolio(tx: Tx, organizationId: string, locationId: string | undefined, asOf: Date, recordedThrough: Date) {
  const enrolled = (process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS ?? "").split(",").map(id => id.trim()).includes(organizationId)
  if (!enrolled) return false
  if (process.env.AR_PORTFOLIO_AGING_ENABLED === "true") return true
  const overflow = await tx.customerReceivableDocument.findFirst({
    where: { organizationId, issuedAt: { lte: asOf }, createdAt: { lte: recordedThrough },
      ...(locationId ? { sourceSalesOrder: { organizationId, locationId } } : {}) },
    orderBy: { id: "asc" }, skip: 1000, select: { id: true },
  })
  return Boolean(overflow)
}

export async function readARPortfolioInTx(tx: Tx, selection: ARPortfolioSelection,
  organization: OpenItemsDashboard["organization"], locations: OpenItemsDashboard["locations"], checkedAt: Date): Promise<OpenItemsDashboard> {
  const { scope, organizationId, asOf, recordedThrough } = selection
  if (scope.page > 1 && !scope.revision) throw new BusinessRuleError("Use the first page's revision to continue.")
  if (scope.counterpartyId && !(await tx.customer.findFirst({ where: { organizationId, id: scope.counterpartyId }, select: { id: true } })))
    throw new NotFoundError("Dashboard customer not found")
  const [result] = await tx.$queryRaw<Totals[]>(arPortfolioTotalsSql(selection))
  if (result.invalid) throw new ConflictError("Posted receivable lifecycle or customer evidence is missing or inconsistent at this boundary.")
  if (result.invalidCurrency) throw new BusinessRuleError("Document currency is unavailable")
  // Omitted instants from old URLs may move on a subsequent request. Only identical evidence may continue.
  const revision = createHash("sha256").update(JSON.stringify([organizationId, organization.timezone, scope.locationId ?? null,
    scope.currency ?? null, scope.counterpartyId ?? null, scope.bucket, scope.queue, scope.search, scope.pageSize,
    result.sourceDocumentCount, result.availableCurrencies, result.digest])).digest("hex")
  if (scope.revision && scope.revision !== revision) throw new ConflictError("Dashboard evidence changed. Refresh from the first page.")
  const rows = await tx.$queryRaw<OpenItemsRow[]>(arPortfolioPageSql(selection))
  const last = rows[rows.length - 1]
  const nextCursor = last?.dueDate && scope.page * scope.pageSize < result.filtered
    ? { id: last.id, dueDate: last.dueDate, page: scope.page + 1, revision } : undefined
  return { kind: "open-items-v1", view: "receivables", organization, locations,
    scope: { locationId: scope.locationId ?? null, currency: scope.currency ?? null }, checkedAt: checkedAt.toISOString(), revision,
    boundary: { asOf: asOf.toISOString(), recordedThrough: recordedThrough.toISOString() },
    evidence: "posted-ar", coverage: result.sourceDocumentCount ? "complete-population" : "no-documents",
    locationBasis: "source-sale", unassignedDocumentCount: 0, sourceDocumentCount: result.sourceDocumentCount,
    availableCurrencies: result.availableCurrencies, queueCounts: result.queueCounts, currencies: result.currencies,
    records: { rows, total: result.filtered, page: scope.page, pageSize: scope.pageSize, ...(nextCursor ? { nextCursor } : {}) } }
}

export async function readARSalesPositionInTx(tx: Tx, organizationId: string, timezone: string, locationId: string | undefined, now: Date) {
  const scope = openItemsScopeSchema.parse({ view: "receivables", locationId })
  const [result] = await tx.$queryRaw<{ invalid: boolean; documentCount: number; currencies: { currency: string; outstanding: string; overdue: string; count: number }[] }[]>(
    arSalesPositionSql({ organizationId, timezone, scope, asOf: now, recordedThrough: now }),
  )
  if (result.invalid) throw new ConflictError("Posted receivable lifecycle or customer evidence is missing or inconsistent at this boundary.")
  return { timezone, checkedAt: now.toISOString(), currencies: result.currencies, documentCount: result.documentCount }
}
