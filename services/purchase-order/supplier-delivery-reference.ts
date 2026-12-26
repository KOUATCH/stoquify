import { z } from "zod"

export const SUPPLIER_DELIVERY_REFERENCE_MAX_LENGTH = 128

export function supplierDeliveryReferenceKey(reference: string) {
  return reference.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase()
}

export const supplierDeliveryReferenceSchema = z.string().trim().min(1)
  .max(SUPPLIER_DELIVERY_REFERENCE_MAX_LENGTH)
  .refine(reference => !/\p{Cc}/u.test(reference) && supplierDeliveryReferenceKey(reference).length <= SUPPLIER_DELIVERY_REFERENCE_MAX_LENGTH)
