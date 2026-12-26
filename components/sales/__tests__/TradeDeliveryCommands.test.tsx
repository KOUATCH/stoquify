import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { TradeDeliveryCommands } from "../TradeDeliveryCommands"
import * as actions from "@/actions/order-to-cash/delivery-order.actions"
import type { DeliveryWorkbenchData } from "@/services/order-to-cash/delivery-workbench.service"

const mockRouter = { replace:jest.fn(), refresh:jest.fn() }
jest.mock("next/navigation",()=>({useRouter:()=>mockRouter}))
jest.mock("next-intl",()=>({useTranslations:()=> (key: string)=>key, useLocale:()=>"en"}))
jest.mock("@/actions/security/step-up-auth.actions",()=>({stepUpWithPasswordAction:jest.fn()}))
jest.mock("@/actions/order-to-cash/delivery-order.actions",()=>({
  createDeliveryOrderAction:jest.fn(), confirmDeliveryOrderAction:jest.fn(), cancelDeliveryOrderAction:jest.fn(),
  postDeliveryGoodsIssueAction:jest.fn(), createDeliveryBillingOutcomeAction:jest.fn(),
}))
const data: DeliveryWorkbenchData = { releasesPaused:false, trackedReservationsEnabled:true, siteId:"site", sites:[{id:"site",name:"Depot"}], page:1, hasNext:false,
  can:{create:false,confirm:false,issue:true,bill:false}, orders:[], customers:[], items:[],
  detail:{id:"order",number:"DO-1",site:"Depot",status:"CONFIRMED",version:3,customer:"Buyer",customerId:"buyer",
    amounts:null,lines:[],reservation:"ACTIVE",issues:[],invoices:[],invoice:null,credit:"RESERVED",holdReason:null} }
const props={data,locale:"en" as const,organizationId:"org",actorId:"user"}
beforeEach(()=>{
  jest.clearAllMocks()
  sessionStorage.clear()
  Object.defineProperty(global.crypto,"randomUUID",{configurable:true,value:()=>"order-command-1"})
})

it("retains the original issue and expected version across a lost reply and reload",async()=>{
  const issue=jest.mocked(actions.postDeliveryGoodsIssueAction)
  issue.mockRejectedValueOnce(new Error("lost reply")).mockResolvedValueOnce({success:true,error:null,status:200,
    data:{order:{id:"order",orderNumber:"DO-1",locationId:"site",version:4,status:"DELIVERED"},replayed:true,creditHold:null}})
  const view=render(<TradeDeliveryCommands {...props}/>)
  fireEvent.click(screen.getByRole("button",{name:"Post goods issue"}))
  expect(await screen.findByRole("alert")).toHaveTextContent("outcome is uncertain")
  const first=issue.mock.calls[0][0]
  expect(first).toEqual({commandId:"order-command-1",salesOrderId:"order",expectedVersion:3})
  view.unmount()
  render(<TradeDeliveryCommands {...props}/>)
  fireEvent.click(await screen.findByRole("button",{name:"Retry the same command"}))
  await waitFor(()=>expect(mockRouter.refresh).toHaveBeenCalledTimes(1))
  expect(issue).toHaveBeenNthCalledWith(2,first)
  expect(sessionStorage.length).toBe(0)
})

it("shows only the controls the viewer is authorized to use",()=>{
  render(<TradeDeliveryCommands {...props} data={{...data,can:{create:false,confirm:false,issue:false,bill:false}}}/>)
  expect(screen.queryByRole("button")).toBeNull()
  expect(actions.postDeliveryGoodsIssueAction).not.toHaveBeenCalled()
})

it("requires fresh warehouse scans and replays the same serial, lot and expiry after a lost reply", async () => {
  const line = {id:"line-1",sku:"TRACED",nameEn:"Pump",nameFr:null,quantity:"1",tracked:true,
    trackSerialNumbers:true,trackBatches:true,trackExpiry:true,picks:[]}
  const tracked = {...data,detail:{...data.detail!,lines:[line]}}
  const issue = jest.mocked(actions.postDeliveryGoodsIssueAction)
  issue.mockRejectedValueOnce(new Error("lost reply")).mockResolvedValueOnce({success:true, error:null, status:200,
    data:{order:{id:"order",orderNumber:"DO-1",locationId:"site",version:4,status:"DELIVERED"},replayed:true,creditHold:null}})
  const view = render(<TradeDeliveryCommands {...props} data={tracked}/>)
  const post = screen.getByRole("button",{name:"Post goods issue"})
  expect(post).toBeDisabled()
  fireEvent.change(screen.getByLabelText("lot"),{target:{value:"B-500"}})
  fireEvent.change(screen.getByLabelText("expiry"),{target:{value:"2030-05-01"}})
  fireEvent.change(screen.getByLabelText("serials"),{target:{value:"S2"}})
  fireEvent.click(post)
  expect(await screen.findByRole("alert")).toHaveTextContent("outcome is uncertain")
  const first = issue.mock.calls[0][0]
  expect(first).toEqual({commandId:"order-command-1",salesOrderId:"order",expectedVersion:3,picks:[
    {lineId:"line-1",quantity:1,allocations:[{quantity:1,serialNumbers:["S2"],batchNumber:"B-500",expiryDate:"2030-05-01"}]},
  ]})
  view.unmount()
  render(<TradeDeliveryCommands {...props} data={tracked}/>)
  fireEvent.click(await screen.findByRole("button",{name:"Retry the same command"}))
  await waitFor(()=>expect(issue).toHaveBeenNthCalledWith(2,first))
})

it("keeps issued billing available during a release pause and hides new goods issue",()=>{
  const paused={...data,releasesPaused:true,can:{...data.can,bill:true}}
  const view=render(<TradeDeliveryCommands {...props} data={paused}/>)
  expect(screen.queryByRole("button",{name:"Post goods issue"})).toBeNull()
  expect(screen.getByRole("status")).toHaveTextContent("Issued orders can still be invoiced")
  view.rerender(<TradeDeliveryCommands {...props} data={{...paused,detail:{...data.detail!,status:"DELIVERED"}}}/>)
  expect(screen.getByRole("button",{name:"Post invoice"})).toBeEnabled()
})
