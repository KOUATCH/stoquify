import { getTranslations } from "next-intl/server"
import { ModuleCompositionWorkbench } from "@/components/modules/ModuleCompositionWorkbench"
import { getModuleCompositionData } from "@/services/modules/module-composition.service"
import { isCommercialModuleSlug } from "@/services/modules/module-control-contracts"
import { routeByKey, withSettingsSurfaceAccess } from "../settings-route-access"

type PageProps = {
  params: Promise<{ locale: string }>
  searchParams?: Promise<{ module?: string | string[] }>
}

export async function generateMetadata({ params }: PageProps) {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: "moduleComposition" })
  return { title: `${t("experience.title")} | Stoquify`, description: t("experience.subtitle") }
}

export default async function SettingsRoutePage({ params, searchParams }: PageProps) {
  const surface = routeByKey("settings-modules")
  if (!surface) throw new Error("Missing settings route surface definition: settings-modules")

  return withSettingsSurfaceAccess({
    params,
    surface,
    onAllowed: async context => {
      const data = await getModuleCompositionData({
        organizationId: context.orgId,
        actorId: context.userId,
        actorPermissions: context.permissions,
      })
      const requestedFocus = (await searchParams)?.module
      const focusModule = isCommercialModuleSlug(requestedFocus) ? requestedFocus : undefined
      return <ModuleCompositionWorkbench key={`${context.orgId}:${context.userId}`} initialData={data} userId={context.userId} focusModule={focusModule} />
    },
  })
}
