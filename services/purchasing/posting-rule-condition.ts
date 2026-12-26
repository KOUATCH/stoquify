import type { Prisma } from "@prisma/client"

export function conditionMatches(
  condition: Prisma.JsonValue | null | undefined,
  context: Record<string, unknown>,
) {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) return true

  return Object.entries(condition as Record<string, unknown>).every(([key, expected]) => {
    // Historical invoices had no recognition context. Keep their legacy rule
    // branch available without changing retained posting request hashes.
    const actual = key === "receiptRecognition" ? (context[key] ?? "LEGACY") : context[key]
    if (Array.isArray(expected)) return expected.includes(actual)
    return actual === expected
  })
}
