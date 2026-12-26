"use server"

import { revalidatePath } from "next/cache"

import { protect, type ProtectedActionContext } from "@/services/_shared/protect"
import { approveProviderSetup, getProviderSetupData, proposeProviderSetup, proposeProviderSetupSchema, providerSetupPath, providerSetupPermission, reviewProviderSetupSchema } from "@/services/payments/provider-setup.service"

function providerActor(context: ProtectedActionContext) {
  return {
    organizationId: context.orgId,
    actorId: context.userId,
    actorPermissions: context.permissions,
    lastAuthAt: context.freshAuth?.lastAuthAt,
  }
}

const basePolicy = { permission: providerSetupPermission, auditResource: "SettlementAccount" }
const mutationPolicy = { ...basePolicy, freshAuth: { maxAgeSeconds: 300 } }

const readSetup = protect(basePolicy, async (_input, context) => getProviderSetupData(providerActor(context)))

const proposeSetup = protect(mutationPolicy, async (input, context) => {
  await proposeProviderSetup(providerActor(context), proposeProviderSetupSchema.parse(input))
  revalidatePath(`/[locale]${providerSetupPath}`, "page")
})

const approveSetup = protect(mutationPolicy, async (input, context) => {
  await approveProviderSetup(providerActor(context), reviewProviderSetupSchema.parse(input))
  revalidatePath(`/[locale]${providerSetupPath}`, "page")
  revalidatePath("/[locale]/dashboard/settings/modules", "page")
})

export async function getProviderSetupDataAction() {
  return readSetup({})
}

export async function proposeProviderSetupAction(input: unknown) {
  return proposeSetup(input)
}

export async function approveProviderSetupAction(input: unknown) {
  return approveSetup(input)
}
