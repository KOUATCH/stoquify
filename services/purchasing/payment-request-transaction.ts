import "server-only"
import { setTimeout as delay } from "node:timers/promises"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { DuplicateKeyConflictError, RetryableConcurrencyError } from "@/services/_shared/action-errors"

export async function paymentRequestTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(work, {
        timeout: 20_000,
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      })
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error
      const concurrent =
        error.code === "P2034" ||
        (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code)))
      if (!concurrent && error.code !== "P2002") throw error
      if (attempt === 3) {
        if (concurrent)
          throw new RetryableConcurrencyError(
            "Concurrent Treasury activity interrupted this operation. Retry the same confirmation.",
          )
        throw new DuplicateKeyConflictError(
          "A payment record already uses this reference. Review the existing outcome.",
        )
      }
      // Allow a competing writer to commit before retrying with a new serializable snapshot.
      await delay(25 * attempt + Math.floor(Math.random() * 25))
    }
  }
}
