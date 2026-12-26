import { getPaymentEvidenceReadinessAction } from "@/actions/payroll/payroll-payment-evidence.actions"
import PayrollPaymentAttendanceReadinessWorkbench from "@/components/payroll/PayrollPaymentAttendanceReadinessWorkbench"
import { payrollReadErrorText } from "@/components/payroll/payroll-ui-copy"
import { pickLocale } from "@/i18n/routing"
import { routeByKey, withPayrollSurfaceAccess } from "../payroll-route-access"

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const locale = pickLocale((await params).locale)
  return locale === "fr"
    ? {
        title: "Préparation des paiements et des présences | Stoquify",
        description: "Vérifiez les coordonnées de paiement, les justificatifs RH et le gel des présences avant d’autoriser les paiements de paie.",
      }
    : {
        title: "Payment and Attendance Readiness | Stoquify",
        description: "Review payment destination evidence, HR proof references and the attendance freeze before payroll payment release.",
      }
}

export default async function PayrollAttendancePage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: rawLocale } = await params
  const locale = pickLocale(rawLocale)

  const surface = routeByKey("payroll-attendance")

  if (!surface) {
    throw new Error("Missing payroll route surface definition: payroll-attendance")
  }

  return withPayrollSurfaceAccess({
    params: Promise.resolve({ locale }),
    surface,
    onAllowed: async () => {
      const result = await getPaymentEvidenceReadinessAction({ limit: 80 })

      return (
        <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
          <div className="dashboard-landing-content mx-auto flex w-full max-w-[1920px] min-w-0 flex-col gap-4 px-4 py-4 sm:px-6 sm:py-6">
            <PayrollPaymentAttendanceReadinessWorkbench
              data={result.success ? result.data : null}
              error={result.success ? null : payrollReadErrorText(result.error, result.status, locale)}
              locale={locale}
            />
          </div>
        </div>
      )
    },
  })
}
