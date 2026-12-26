import { render, screen, within } from "@testing-library/react"
import en from "@/messages/en.json"
import fr from "@/messages/fr.json"
import { InvoiceLineMatchComparison } from "../InvoiceLineMatchComparison"

let mockLocale: "en" | "fr" = "en"
jest.mock("next-intl", () => ({
  useLocale: () => mockLocale,
  useTranslations: () => (key: string) => key.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown>)[part], (mockLocale === "fr" ? fr : en).invoiceMatchComparison),
}))

test.each([["en", en], ["fr", fr]] as const)("renders named invoice differences in %s", (locale, messages) => {
  const copy = messages.invoiceMatchComparison
  mockLocale = locale
  render(<InvoiceLineMatchComparison currency="XAF" comparisons={[
      { kind: "PRICE", expected: "400.00", invoiced: "400.00", difference: "0.00" },
      { kind: "DISCOUNT", expected: "40.00", invoiced: "45.00", difference: "5.00" },
      { kind: "FREIGHT", expected: "20.00", invoiced: "25.00", difference: "5.00" },
      { kind: "TAX", expected: "40.00", invoiced: "0.00", difference: "-40.00" },
  ]} />)
  const rows = within(screen.getByRole("list", { name: copy.title })).getAllByRole("listitem")
  expect(within(rows[0]).queryByText(copy.hold)).not.toBeInTheDocument()
  expect(within(rows[1]).getByText(copy.kinds.DISCOUNT)).toBeVisible()
  expect(within(rows[2]).getByText(copy.kinds.FREIGHT)).toBeVisible()
  expect(within(rows[3]).getByText(copy.kinds.TAX)).toBeVisible()
  expect(within(rows[3]).getByText(locale === "fr" ? "-40,00 XAF" : "-40.00 XAF")).toBeVisible()
  expect(screen.getAllByText(copy.hold)).toHaveLength(3)
})

test("distinguishes missing evidence from a verified legacy price comparison", () => {
  mockLocale = "en"
  render(<>
    <InvoiceLineMatchComparison currency="XAF" comparisons={null} />
    <InvoiceLineMatchComparison currency="XAF" comparisons={[{ kind: "PRICE", expected: "100.00", invoiced: "110.00", difference: "10.00" }]} />
  </>)
  expect(screen.getByText(en.invoiceMatchComparison.unavailable)).toBeVisible()
  expect(screen.getByText(en.invoiceMatchComparison.priceOnly)).toBeVisible()
  expect(screen.queryByText(en.invoiceMatchComparison.kinds.DISCOUNT)).not.toBeInTheDocument()
})
