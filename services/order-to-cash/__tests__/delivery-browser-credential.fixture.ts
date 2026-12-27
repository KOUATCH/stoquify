import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"

export async function createBrowserCredentials(actor: { organizationId: string; actorId: string; roleId: string }, grants: string[]) {
  const password = randomUUID() + "Aa9!"
  const hash = await hashPassword(password)
  const { email } = await db.$transaction(async tx => {
    if (grants.length > 0) {
      const role = await tx.role.findUniqueOrThrow({ where: { organizationId: actor.organizationId, id: actor.roleId } })
      await tx.role.update({ where: { organizationId: actor.organizationId, id: actor.roleId },
        data: { permissions: { set: [...new Set([...role.permissions, ...grants])] } } })
    }
    const user = await tx.user.update({ where: { organizationId: actor.organizationId, id: actor.actorId },
      data: { password: hash }, select: { email: true } })
    await tx.account.create({ data: { userId: actor.actorId, accountId: actor.actorId, providerId: "credential", password: hash } })
    return user
  })
  return { email, password }
}
