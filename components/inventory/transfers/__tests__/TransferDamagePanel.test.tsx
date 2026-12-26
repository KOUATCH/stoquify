import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  executeTransferDamage,
  getTransferDamage,
} from "@/actions/inventory/transferDamageActions";
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions";
import en from "@/messages/en.json";
import type { TransferTrackingRow } from "@/types/transferLifecycle";
import type {
  TransferDamageCaseDTO,
  TransferDamageDetail,
} from "@/types/transferDamage";
import { TransferDamagePanel } from "../TransferDamagePanel";

jest.mock("@/hooks/useTransferQueries", () => ({
  TransferKeys: { detail: (transferId: string, orgId: string) => ["transfers", "detail", transferId, orgId] },
}));
jest.mock("@/actions/inventory/transferDamageActions", () => ({
  executeTransferDamage: jest.fn(),
  getTransferDamage: jest.fn(),
}));
jest.mock("@/actions/security/step-up-auth.actions", () => ({
  stepUpWithPasswordAction: jest.fn(),
}));
jest.mock("next-intl", () => ({
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString() }),
  useTranslations:
    (namespace: string) =>
    (key: string, values: Record<string, string> = {}) => {
      const message = (namespace + "." + key)
        .split(".")
        .reduce((obj: any, part) => obj[part], en);
      return String(message).replace(/\{(\w+)\}/g, (_, name) => values[name]);
    },
}));

const copy = en.inventoryTransferLifecycle.damage;
const row: TransferTrackingRow = {
  allocationId: "allocation",
  lineId: "line",
  itemId: "item",
  movements: [],
  serialNumber: "S2",
  batchNumber: null,
  expiryDate: null,
  currency: "XAF",
  siteCurrency: "XAF",
  dispatchedQuantity: 1,
  dispatchedValue: "100",
  receivedQuantity: 0,
  receivedValue: "0",
  inTransitQuantity: 1,
  inTransitValue: "100",
  sourceQuantity: 0,
  sourceValue: "0",
  destinationQuantity: 0,
  destinationValue: "0",
};

const time = "2026-11-20T14:00:00.000Z"
const inspected: TransferDamageCaseDTO = {
  id:"case",allocationId:"allocation",locationId:"dst",status:"QUARANTINED",quantity:1,value:"100.00",currency:"XAF",
  serialNumber:"S2",batchNumber:null,expiry:null,adjustmentId:null,journalEntryId:null,periodId:null,
  allowedOperations:[],events:[{operation:"INTAKE",actorId:"receiver",actorName:"Receiver",reason:"Case dented.",occurredAt:time}],
}
function mount(viewerId:string,canIntake:boolean,cases:TransferDamageCaseDTO[]=[], enabled=true) {
  const data: TransferDamageDetail & {viewerId:string} = {viewerId,enabled,canIntake,cases,updatedAt:time}
  jest.mocked(getTransferDamage).mockResolvedValue({success:true,data})
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  return render(<QueryClientProvider client={client}><TransferDamagePanel organizationId="org" transferId="transfer"
    rows={[row]} lines={[]} destination="Central" refreshTransfer={jest.fn()}/></QueryClientProvider>)
}
beforeEach(()=>{jest.resetAllMocks();sessionStorage.clear()})

it("replays the original full decision after a lost response and browser reload",async()=>{
  const submit=jest.mocked(executeTransferDamage)
  submit.mockRejectedValueOnce(new Error("Lost acknowledgement")).mockResolvedValueOnce({success:true,
    data:{caseId:"case",status:"QUARANTINED",updatedAt:time,replayed:true}})
  const first=mount("receiver",true)
  await userEvent.click(await screen.findByRole("button",{name:copy.action.INTAKE}))
  const form=within(screen.getByRole("form",{name:copy.action.INTAKE}))
  await userEvent.type(form.getByLabelText(copy.reason),"Case dented.")
  await userEvent.click(form.getByRole("button",{name:copy.action.INTAKE}))
  expect(await form.findByRole("button",{name:copy.retry})).toBeVisible()
  const sent=submit.mock.calls[0][0]
  first.unmount()
  const observer=mount("another-user",false,[inspected])
  expect(await screen.findByText("Case dented.")).toBeVisible()
  expect(screen.queryByRole("button")).toBeNull()
  observer.unmount()
  mount("receiver",false,[inspected])
  await userEvent.click(await screen.findByRole("button",{name:copy.retry}))
  expect(await screen.findByText(copy.saved)).toBeVisible()
  expect(submit).toHaveBeenNthCalledWith(2,sent)
  expect(sessionStorage.length).toBe(0)
})

it("offers the manager's existing inspections during an intake pause",async()=>{
  mount("manager",false,[{...inspected,allowedOperations:["RELEASE","REQUEST_DISCARD"]}],false)
  expect(await screen.findByRole("button",{name:copy.action.RELEASE})).toBeEnabled()
  expect(screen.getByRole("button",{name:copy.action.REQUEST_DISCARD})).toBeEnabled()
  expect(screen.queryByRole("button",{name:copy.action.INTAKE})).toBeNull()
  expect(screen.queryByRole("button",{name:copy.action.WRITE_OFF})).toBeNull()
})
