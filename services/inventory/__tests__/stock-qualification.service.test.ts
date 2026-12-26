import { Prisma } from "@prisma/client"
import { reconcileStockLevel } from "../stock-qualification.service"

jest.mock("server-only", () => ({}))
const quantity = (n: string) => new Prisma.Decimal(n)
const level = {
  itemId: "unit", version: 3, hand: quantity("10"), reserved: quantity("3.500"), available: quantity("6.5"),
  counted: quantity("10"), stale: false, eligible: true,
}
const owner = { sourceId: "line", itemId: "unit", quantity: quantity("5"), remaining: quantity("3.500"), valid: true }
const claim = { ...owner, sourceKind: "ORDER" }
const review = (change = {}, owners = [owner], claims: typeof claim[] = []) =>
  reconcileStockLevel({ ...level, ...change }, owners, claims)

it("only adopts the outstanding part of a matched prior delivery", () => {
  const result = review()
  expect(result.issues).toEqual([])
  expect(result.adopt).toEqual([{ sourceId: "line", quantity: "5.000", remaining: "3.500" }])
  expect(review({}, [owner], [claim]).adopt).toEqual([])
})

it("does not silently assign manual holds or stale terminal claims", () => {
  expect(review({}, []).issues).toContain("UNEXPLAINED_RESERVED")
  expect(review({}, [owner], [{ ...claim, remaining: quantity("0") }]).issues).toContain("CLAIM_MISMATCH")
  expect(review({}, [], [claim]).issues).toContain("UNMATCHED_CLAIM")
})

it("counts grants once and never treats their expiry as a surrender", () => {
  const grant = { ...claim, sourceKind: "GRANT", remaining: quantity("2") }
  const result = review({ reserved: quantity("5.5"), available: quantity("4.5") }, [owner], [grant])
  expect(result.expectedReserved).toEqual("5.500")
  expect(result.issues).toEqual(["UNRESOLVED_GRANT"])
})

it.each([
  [{ counted: null }, "MISSING_PHYSICAL_COUNT"],
  [{ counted: quantity("3.499") }, "PHYSICAL_SHORTAGE"],
  [{ counted: quantity("11") }, "PHYSICAL_MISMATCH"],
  [{ available: quantity("6.501") }, "PROJECTION_DRIFT"],
  [{ stale: true }, "STALE_COUNT"],
  [{ eligible: false }, "INELIGIBLE_ITEM"],
  [{ hand: quantity("2"), available: quantity("-1.5") }, "OVERCOMMITTED"],
])("fails closed for %s", (change, reason) => {
  expect(review(change).issues).toContain(reason)
  expect(review(change).adopt).toEqual([])
})

it("does not substitute another owner's equal quantity", () => {
  expect(review({}, [owner], [{ ...claim, sourceId: "other" }]).issues).toContain("UNMATCHED_CLAIM")
  expect(review({}, [{ ...owner, valid: false }]).issues).toContain("INVALID_RESERVATION")
})
