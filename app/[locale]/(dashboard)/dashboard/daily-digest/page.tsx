import { persistenceEnabled } from "@/services/command-center/authority"
import type { Metadata } from "next"

import { DailyHabitDigestDashboard } from "@/components/daily-habit/DailyHabitDigestDashboard"
import { getDailyHabitDigestData } from "@/services/daily-habit/daily-habit-digest.service"
import { resolveCommandAgentRollout } from "@/services/agents/agent-rollout.service"
import { isCopilotProposalReleaseAvailable } from "@/services/ai/copilot-proposal-release.service"
import { routeByKey, withDailyDigestSurfaceAccess } from "./daily-digest-route-access"

export const metadata: Metadata = {
  title: "Daily Habit Digest | Stoquify",
  description: "Read-only role-specific daily and weekly digest surfaces from existing command signals.",
}

export default async function DailyHabitDigestPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const surface = routeByKey("daily-digest")

  if (!surface) {
    throw new Error("Missing daily digest route surface definition: daily-digest")
  }

  return withDailyDigestSurfaceAccess({
    params,
    surface,
    onAllowed: async (ctx, locale) => {
      const data = await getDailyHabitDigestData({
        operatingAccessContext: ctx,
        locale,
        organizationId: ctx.orgId,
        actorId: ctx.userId,
        actorPermissions: ctx.permissions,
        actorRoleCodes: ctx.roles.map((role) => role.code),
        isSuperUser: ctx.isSuperUser,
      })

      const commandAgentAccess = resolveCommandAgentRollout({
        organizationId: ctx.orgId,
        roleCodes: ctx.roles.map((role) => role.code),
        permissions: ctx.permissions,
      })

      const proposalDraftsEnabled = commandAgentAccess.canRun && commandAgentAccess.canRender
        && await isCopilotProposalReleaseAvailable({
          organizationId: ctx.orgId,
          roleCodes: ctx.roles.map((role) => role.code),
        })

      return (
        <DailyHabitDigestDashboard
          followUpEnabled={persistenceEnabled()}
          data={data}
          locale={locale}
          commandAgentAccess={commandAgentAccess}
          proposalDraftsEnabled={proposalDraftsEnabled}
        />
      )
    },
  })
}
