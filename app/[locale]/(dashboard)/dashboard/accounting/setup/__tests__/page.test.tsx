import { render, screen } from "@testing-library/react"

import { getAccountingSetupDataAction } from "@/actions/accounting/settings.actions"
import { checkPermission } from "@/config/useAuth"

import AccountingSetupPage from "../page"

jest.mock("@/app/[locale]/(dashboard)/dashboard/accounting/accounting-route-access", () => ({
  routeByKey: jest.fn(() => ({ key: "accounting-test" })),
  withAccountingSurfaceAccess: jest.fn(({ onAllowed }) => onAllowed({ orgId: "org-1" }, "en")),
}))

jest.mock("@/config/useAuth", () => ({
  checkPermission: jest.fn(),
}))

jest.mock("@/actions/accounting/settings.actions", () => ({
  configureOperationalPostingAction: jest.fn(),
  closeAccountingPeriodAction: jest.fn(),
  createFiscalYearAction: jest.fn(),
  ensureDefaultJournalsAction: jest.fn(),
  getAccountingSetupDataAction: jest.fn(),
  installAccountingSetupPostingRuleDefaultsAction: jest.fn(),
  markAccountingSetupReadyAction: jest.fn(),
  updateAccountingSettingsAction: jest.fn(),
}))

jest.mock("next/navigation", () => ({
  redirect: jest.fn(),
}))

jest.mock("lucide-react", () => {
  const React = jest.requireActual("react")
  const Icon = (props: Record<string, unknown>) => React.createElement("svg", props)

  return {
    Search: Icon,
    X: Icon,
    Check: Icon,
    ChevronDown: Icon,
    ChevronUp: Icon,
    BookOpenCheck: Icon,
    CalendarDays: Icon,
    CheckCircle2: Icon,
    Landmark: Icon,
    Settings2: Icon,
  }
})

jest.mock("../../_components/accounting-ui", () => ({
  AccountingMessage: ({ error, notice }: { error?: unknown; notice?: unknown }) => (
    <div>
      {error ? <p>{String(error)}</p> : null}
      {notice ? <p>{String(notice)}</p> : null}
    </div>
  ),
  AccountingPageShell: ({
    title,
    children,
  }: {
    title: string
    children: React.ReactNode
  }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
  AccountingPanel: ({
    title,
    description,
    actions,
    children,
  }: {
    title: string
    description?: string
    actions?: React.ReactNode
    children: React.ReactNode
  }) => (
    <section>
      <h2>{title}</h2>
      {description ? <p>{description}</p> : null}
      {actions}
      {children}
    </section>
  ),
  AccountingStatCard: ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
    <div>
      <span>{label}</span>
      <strong>{value}</strong>
      {sub ? <small>{sub}</small> : null}
    </div>
  ),
  accountingDate: (value: Date) => value.toISOString().slice(0, 10),
}))

const mockCheckPermission = checkPermission as jest.Mock
const mockGetAccountingSetupDataAction = getAccountingSetupDataAction as jest.Mock

const pageProps = {
  params: Promise.resolve({ locale: "en" }),
  searchParams: Promise.resolve({ notice: "Ready" }),
}

const setupData = {
  settings: {
    accountingEnabled: true,
    setupStatus: "READY",
    baseCurrency: "XAF",
    countryPack: "OHADA",
    fiscalYearStartMonth: 1,
    fiscalYearStartDay: 1,
  },
  fiscalYears: [
    {
      id: "fy-1",
      name: "FY 2026",
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-12-31"),
      status: "OPEN",
    },
  ],
  periods: [
    {
      id: "period-1",
      name: "January 2026",
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-01-31"),
      status: "OPEN",
    },
  ],
  journals: [
    {
      id: "journal-1",
      code: "OD",
      nameEn: "Operations journal",
      type: "GENERAL",
      isActive: true,
      allowManualEntries: true,
    },
  ],
  postingRuleDefaults: [],
}

describe("AccountingSetupPage", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCheckPermission.mockResolvedValue(true)
    mockGetAccountingSetupDataAction.mockResolvedValue({
      success: true,
      data: setupData,
    })
  })

  it("requires accounting setup manage permission before loading setup data", async () => {
    render(await AccountingSetupPage(pageProps))

    expect(mockCheckPermission).toHaveBeenCalledWith("accounting.setup.manage")
    expect(mockGetAccountingSetupDataAction).toHaveBeenCalledWith({})
    expect(screen.getByRole("heading", { name: "Ledger Setup" })).toBeInTheDocument()
    expect(screen.getByText("READY")).toBeInTheDocument()
    expect(screen.getByText("Operations journal")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Install reviewed defaults" })).not.toBeInTheDocument()
  })

  it.each([
    ["en", "Default posting rules", "Goods receipt", "Records accepted goods.", "Install reviewed defaults"],
    ["fr", "Règles d’écriture par défaut", "Réception des marchandises", "Comptabilise les marchandises acceptées.", "Installer les règles vérifiées"],
  ])("lists the reviewed codes in the %s setup form", async (locale, title, name, description, buttonLabel) => {
    const rule = {
      code: "PO_GOODS_RECEIPT_DEFAULT",
      nameEn: "Goods receipt",
      nameFr: "Réception des marchandises",
      descriptionEn: "Records accepted goods.",
      descriptionFr: "Comptabilise les marchandises acceptées.",
    }
    mockGetAccountingSetupDataAction.mockResolvedValue({
      success: true,
      data: { ...setupData, postingRuleDefaults: [rule] },
    })

    render(await AccountingSetupPage({ ...pageProps, params: Promise.resolve({ locale }) }))

    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument()
    expect(screen.getByText(name)).toBeVisible()
    expect(screen.getByText(description)).toBeVisible()
    expect(screen.getByText(rule.code)).toBeVisible()
    const form = screen.getByRole("button", { name: buttonLabel }).closest("form")
    expect(new FormData(form!).getAll("reviewedCodes")).toEqual([rule.code])
  })

  it("requires account choices for cash variance and explains unavailable accrual accounts", async () => {
    const expense = { id: "account-expense", code: "658", nameEn: "Expense" }
    const income = { id: "account-income", code: "758", nameEn: "Income" }
    mockGetAccountingSetupDataAction.mockResolvedValue({
      success: true,
      data: { ...setupData, operationalPostingSetup: [
        { kind: "drawer-close", firstAccounts: [expense], secondAccounts: [income] },
        { kind: "expense-approval", firstAccounts: [expense], secondAccounts: [] },
      ] },
    })

    render(await AccountingSetupPage(pageProps))

    expect(screen.getByRole("combobox", { name: "Shortage expense account" })).toBeRequired()
    expect(screen.getByRole("combobox", { name: "Overage income account" })).toBeRequired()
    expect(screen.getByRole("option", { name: "658 · Expense" })).toBeInTheDocument()
    expect(screen.getByText("Set up the required accounts in the chart of accounts.")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Install posting rule" })).toHaveLength(1)
  })

  it("stops before setup data access when setup permission is denied", async () => {
    mockCheckPermission.mockRejectedValue(new Error("Forbidden"))

    await expect(AccountingSetupPage(pageProps)).rejects.toThrow("Forbidden")

    expect(mockCheckPermission).toHaveBeenCalledWith("accounting.setup.manage")
    expect(mockGetAccountingSetupDataAction).not.toHaveBeenCalled()
  })

  it("localizes the French period-closing control and retained closed status", async () => {
    const frenchProps = { ...pageProps, params: Promise.resolve({ locale: "fr" }) }
    const view = render(await AccountingSetupPage(frenchProps))
    expect(screen.getByRole("button", { name: "Clôturer" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Périodes comptables" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument()

    mockGetAccountingSetupDataAction.mockResolvedValue({
      success: true,
      data: { ...setupData, periods: setupData.periods.map(period => ({ ...period, status: "CLOSED" })) },
    })
    view.rerender(await AccountingSetupPage(frenchProps))
    expect(screen.getByText("Clôturée")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Clôturer" })).not.toBeInTheDocument()
  })

  it("keeps setup data action errors inside the setup access panel after permission succeeds", async () => {
    mockGetAccountingSetupDataAction.mockResolvedValue({
      success: false,
      status: "error",
      error: "Setup data unavailable",
    })

    render(await AccountingSetupPage(pageProps))

    expect(mockCheckPermission).toHaveBeenCalledWith("accounting.setup.manage")
    expect(mockGetAccountingSetupDataAction).toHaveBeenCalledWith({})
    expect(screen.getByText("Accounting setup access")).toBeInTheDocument()
    expect(screen.getByText("Setup data unavailable")).toBeInTheDocument()
  })
})
