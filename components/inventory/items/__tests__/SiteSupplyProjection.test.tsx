import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { getSiteProjectedSupply } from "@/actions/inventory/siteProjectedSupplyActions"
import type { SiteProjectedSupply } from "@/types/siteProjectedSupply"
import { SiteSupplyProjection } from "../SiteSupplyProjection"

jest.mock("@/actions/inventory/siteShortageReviewActions", () => ({ getSiteShortageReview: jest.fn() }))
jest.mock("@/actions/inventory/siteProjectedSupplyActions", () => ({ getSiteProjectedSupply: jest.fn() }))
jest.mock("@/i18n/navigation", () => ({ Link: ({ href, children }: {href:string; children: React.ReactNode}) => <a href={href}>{children}</a> }))

const projection: SiteProjectedSupply = {
  asOf:"2026-11-20T12:00:00Z", itemId:"item", locationId:"site", purchaseVisible:true, page:1,pageSize:10,totalRows:1,
  summary: { projectedAvailable:6,available:2,reserved:0,transferInTransit:0,transferUncertain:0,purchaseDue:4,accepted:2,held:3,rejected:1,overdue:0,unassignedPurchase:0,uncertain:0 },
  rows:[{id:"line",kind:"PURCHASE_ORDER",documentId:"po",reference:"PO-1",href:"/dashboard/purchase-orders/po",status:"APPROVED",reason:"PURCHASE_DUE",quantity:4,dueDate:"2026-12-01",occurredAt:"2026-11-20T10:00:00Z",contributes:true}],
}
beforeEach(() => { jest.resetAllMocks() })

it("loads on demand, shows the site projection and clears old documents when refresh fails", async () => {
  ;(getSiteProjectedSupply as jest.Mock).mockResolvedValueOnce({success:true,data:projection})
    .mockResolvedValueOnce({success:false,error:{code:"FORBIDDEN"}})
  render(<SiteSupplyProjection organizationId="org" itemId="item" locationId="site" locale="en" unit="each" />)
  expect(getSiteProjectedSupply).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button",{name:"Projected supply"}))
  expect(await screen.findByRole("link",{name:"PO-1"})).toHaveAttribute("href","/dashboard/purchase-orders/po")
  const region=within(screen.getByRole("region",{name:"Projected supply"}))
  expect(region.getByText("Included in projection",{exact:false})).toBeVisible()
  fireEvent.click(region.getByRole("button",{name:"Refresh"}))
  expect(await region.findByRole("alert")).toHaveTextContent("Supply data for this site is unavailable.")
  expect(region.queryByRole("link",{name:"PO-1"})).toBeNull()
})

it("distinguishes an unknown balance from a zero transfer quantity for a restricted reader", async () => {
  ;(getSiteProjectedSupply as jest.Mock).mockResolvedValue({success:true,data:{...projection,purchaseVisible:false,rows:[],totalRows:0,summary:{...projection.summary,available:null,reserved:null,projectedAvailable:null,purchaseDue:null,unassignedPurchase:null,uncertain:null}}})
  render(<SiteSupplyProjection organizationId="org" itemId="item" locationId="site" locale="fr" unit={null} />)
  fireEvent.click(screen.getByRole("button",{name:"Approvisionnement prévisionnel"}))
  await waitFor(()=>expect(screen.getByText(/nécessitent un accès aux achats/)).toBeVisible())
  expect(screen.getAllByText("Indisponible")).toHaveLength(3)
  expect(screen.queryByText("Attendu des commandes")).toBeNull()
  expect(screen.getAllByText("0").length).toBeGreaterThan(0)
})
