import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { invoiceOriginBrowserPOSFixture } from "@/tests/s12/pos-fixture"
import { commitPOSSale } from "@/services/pos/pos.service"
import { postControlledOpeningReceivableInTx } from "@/services/accounting/opening-receivable.service"
import { hashCsvContent, hashStablePayload } from "@/services/onboarding/master-data-csv"
import type { HistoricInvoice } from "@/tests/e2e/delivery-invoice-origin-fixture"

export async function postedInvoiceHistory() {
  const pos = await invoiceOriginBrowserPOSFixture()
  const sale = await commitPOSSale(pos.request)
  expect(sale.replayed).toBe(false)
  expect((await commitPOSSale(pos.request)).replayed).toBe(true)
  const organizationId = pos.organizationId
  const posInvoice = await db.customerReceivableDocument.findFirstOrThrow({
    where: { organizationId, sourceSalesOrderId: pos.salesOrderId },
    select: {
      documentNumber: true,
      id: true,
      totalAmount: true,
      initialUnpaidAmount: true,
      deliveryBillingOutcomeId: true,
    },
  })
  expect(posInvoice.deliveryBillingOutcomeId).toBeNull()
  expect([posInvoice.totalAmount.toFixed(2), posInvoice.initialUnpaidAmount.toFixed(2)]).toEqual([
    "10.00",
    "4.00",
  ])

  // Only the approved upstream manifest is seeded. The production opening writer creates the
  // immutable AR document, its first lifecycle state, debtor ledger entry and operation receipt.
  const opening = await db.$transaction(
    async (tx) => {
      const customer = await tx.customer.create({
        data: { organizationId, name: "Imported opening customer" },
      })
      const approver = await tx.user.create({
        data: {
          organizationId,
          email: randomUUID() + "@example.invalid",
          firstName: "Opening reviewer",
          lastName: "Fixture",
          isVerified: true,
          emailVerified: true,
          mfaBackupCodes: [],
        },
      })
      const ar = await tx.chartOfAccount.findFirstOrThrow({ where: { organizationId, code: "TEST_AR" } })
      const equity = await tx.chartOfAccount.create({
        data: {
          organizationId,
          code: "OPENING_EQUITY",
          nameEn: "Opening equity",
          type: "EQUITY",
          normalBalance: "CREDIT",
          currency: "XAF",
        },
      })
      const period = await tx.accountingPeriod.findFirstOrThrow({ where: { organizationId, status: "OPEN" } })
      const cutoverDate = "2026-10-01",
        arSource = "imported-ar-1"
      const source = {
        version: "opening-position-v1",
        country: "CM",
        currency: "XAF",
        timezone: "Africa/Douala",
        cutoverDate,
        evidenceReference: "synthetic:opening-history",
        stock: [],
        openItems: [
          {
            sourceId: arSource,
            kind: "AR",
            counterparty: "Opening debtor",
            document: "OPENING-HISTORICAL-1",
            account: "AR",
            sourceDate: "2026-09-01",
            dueDate: "2026-10-15",
            currency: "XAF",
            original: "120.00",
            settled: "20.00",
            outstanding: "100.00",
          },
        ],
        ledger: [
          {
            sourceId: "opening-ar",
            account: "AR",
            domain: "AR",
            side: "DEBIT",
            amount: "100.00",
            currency: "XAF",
            covers: [arSource],
          },
          {
            sourceId: "opening-equity",
            account: "Equity",
            domain: "EQUITY",
            side: "CREDIT",
            amount: "100.00",
            currency: "XAF",
            covers: [],
          },
        ],
      }
      const controls = {
        version: "opening-controls-v1",
        evidenceReference: "synthetic:control",
        country: "CM",
        currency: "XAF",
        cutoverDate,
        stock: "0.00",
        ar: "100.00",
        ap: "0.00",
        debit: "100.00",
        credit: "100.00",
        quantities: [],
      }
      const mappings = {
        customers: [{ source: "Opening debtor", targetId: customer.id }],
        accounts: [
          { source: "AR", targetId: ar.id },
          { source: "Equity", targetId: equity.id },
        ],
        items: [],
        locations: [],
        suppliers: [],
      }
      const sourceContent = JSON.stringify(source),
        controlsContent = JSON.stringify(controls)
      const manifest = {
        sourceHash: hashCsvContent(sourceContent),
        controlsHash: hashCsvContent(controlsContent),
        mappingHash: hashStablePayload(mappings),
      }
      const manifestDigest = hashStablePayload(manifest),
        at = new Date()
      const revision = await tx.financialOpeningRevision.create({
        data: {
          organizationId,
          cutoverDate,
          revision: 1,
          sourceFilename: "opening-source.json",
          controlsFilename: "opening-controls.json",
          sourceContent,
          controlsContent,
          ...manifest,
          datasetHash: hashStablePayload({ source, controls }),
          manifestDigest,
          manifest,
          mappings,
          commandHash: manifestDigest,
          idempotencyKey: randomUUID(),
          createdById: pos.userId,
        },
      })
      await tx.financialOpeningRevision.update({
        where: { id: revision.id },
        data: {
          status: "REVIEWED",
          reviewedById: approver.id,
          reviewedAt: at,
          reviewDigest: manifestDigest,
          reviewKey: randomUUID(),
          reviewCommandHash: manifestDigest,
          conclusion: "Independent synthetic review of opening balance.",
        },
      })
      const execution = await tx.financialOpeningExecution.create({
        data: {
          organizationId,
          cutoverDate,
          revisionId: revision.id,
          activeScopeKey: organizationId + ":" + cutoverDate,
          manifestDigest,
          periodId: period.id,
          periodVersion: period.controlVersion,
          approvedById: approver.id,
          approvedAt: at,
          expiresAt: new Date(+at + 86_400_000),
          approvalKey: randomUUID(),
          approvalHash: hashStablePayload({ revisionId: revision.id, manifestDigest, approver: approver.id }),
          conclusion: "Approve synthetic opening receivable.",
        },
      })
      const receipt = await postControlledOpeningReceivableInTx(tx, organizationId, execution.id, arSource)
      const doc = await tx.customerReceivableDocument.findUniqueOrThrow({ where: { id: receipt.documentId } })
      expect([doc.sourceSalesOrderId, doc.openingRevisionId, doc.initialPaidAmount.toFixed(2)]).toEqual([
        null,
        revision.id,
        "20.00",
      ])
      return {
        number: doc.documentNumber,
        arId: doc.id,
        customerId: customer.id,
        amount: doc.initialUnpaidAmount.toFixed(2),
      }
    },
    { timeout: 60_000 },
  )
  const posRow: HistoricInvoice = {
    number: posInvoice.documentNumber,
    arId: posInvoice.id,
    customerId: pos.customerId,
    amount: posInvoice.initialUnpaidAmount.toFixed(2),
  }
  return { organizationId, pos: posRow, opening }
}
