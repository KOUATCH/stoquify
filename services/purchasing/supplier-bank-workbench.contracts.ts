import type { SupplierBankChangeStatus } from "@prisma/client"

export type SupplierBankDestinationPreview = {
  bankName: string | null
  accountNumberMasked: string | null
  mobileMoneyProvider: string | null
  mobileMoneyPhoneMasked: string | null
}

export type SupplierBankChangeListItem = SupplierBankDestinationPreview & {
  id: string
  status: SupplierBankChangeStatus
  bankAccountId: string | null
  requestedAt: string
  decidedAt: string | null
  requestedByCurrentActor: boolean
  supportingDocumentHash: string | null
}

export type SupplierBankWorkbench = {
  supplier: { id: string; name: string }
  actorId: string
  canRequest: boolean
  canApprove: boolean
  accounts: Array<SupplierBankDestinationPreview & { id: string; isPrimary: boolean }>
  requests: SupplierBankChangeListItem[]
}
