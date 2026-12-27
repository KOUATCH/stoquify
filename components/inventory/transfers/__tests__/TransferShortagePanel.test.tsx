import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  executeTransferShortage,
  getTransferShortages,
} from "@/actions/inventory/transferShortageActions";
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions";
import en from "@/messages/en.json";
import type { TransferTrackingRow } from "@/types/transferLifecycle";
import type {
  TransferShortageCaseDTO,
  TransferShortageDetail,
} from "@/types/transferShortage";
import { TransferShortagePanel } from "../TransferShortagePanel";

jest.mock("@/actions/inventory/transferShortageActions", () => ({
  executeTransferShortage: jest.fn(),
  getTransferShortages: jest.fn(),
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

const copy = en.inventoryTransferLifecycle.shortage;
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
const confirmed: TransferShortageCaseDTO = {
  id: "case",
  allocationId: row.allocationId,
  status: "CONFIRMED",
  quantity: 1,
  value: "100",
  currency: "XAF",
  adjustmentId: null,
  journalEntryId: null,
  periodId: null,
  allowedOperations: [],
  events: [
    {
      operation: "CONFIRM",
      actorId: "manager",
      actorName: "Store Manager",
      occurredAt: "2026-11-20T14:00:00Z",
      reason: "Count checked.",
    },
  ],
};
function mount(canReport: boolean, cases: TransferShortageCaseDTO[], refreshTransfer: (updatedAt?: string) => void | Promise<unknown> = jest.fn()) {
  const data: TransferShortageDetail = {
    enabled: true,
    canReport,
    cases,
    updatedAt: "2026-11-20T14:00:00Z",
  };
  (getTransferShortages as jest.Mock).mockResolvedValue({
    success: true,
    data,
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TransferShortagePanel
        organizationId="org"
        transferId="transfer"
        rows={[row]}
        refreshTransfer={refreshTransfer}
      />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  jest.resetAllMocks();
});

it("lets a reader inspect the manager's decision without offering a write", async () => {
  mount(false, [confirmed]);
  expect(await screen.findByText("Confirmed by Store Manager")).toBeVisible();
  expect(screen.getByText("Count checked.")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it("sends the same reviewed report and request ID after a lost response", async () => {
  const submit = executeTransferShortage as jest.Mock;
  submit
    .mockRejectedValueOnce(new Error("Connection closed"))
    .mockResolvedValueOnce({ success: true, data: { updatedAt: "2026-11-20T14:05:00Z" } });
  mount(true, []);
  await userEvent.click(
    await screen.findByRole("button", { name: copy.action.REPORT }),
  );
  const form = within(screen.getByRole("form", { name: copy.action.REPORT }));
  expect(form.getByLabelText(copy.missingQuantity)).toHaveValue("1");
  await userEvent.type(
    form.getByLabelText(copy.reason),
    "Second count still short.",
  );
  const save = form.getByRole("button", { name: copy.action.REPORT });
  await userEvent.click(save);
  expect(await form.findByText(copy.responseLost)).toBeVisible();
  await userEvent.click(save);
  expect(await screen.findByText(copy.saved)).toBeVisible();
  expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0]);
  expect(submit.mock.calls[1][0]).toMatchObject({
    requestId: expect.any(String),
    operation: "REPORT",
    quantity: "1",
  });
});

it("requires fresh authentication before posting and preserves the reviewed write-off", async () => {
  const submit = executeTransferShortage as jest.Mock;
  submit
    .mockResolvedValueOnce({
      success: false,
      error: { code: "FRESH_AUTH_REQUIRED" },
    })
    .mockResolvedValueOnce({ success: true, data: { updatedAt: "2026-11-20T14:05:00Z" } });
  (stepUpWithPasswordAction as jest.Mock).mockResolvedValue({ success: true });
  mount(false, [{ ...confirmed, allowedOperations: ["WRITE_OFF"] }]);
  await userEvent.click(
    await screen.findByRole("button", { name: copy.action.WRITE_OFF }),
  );
  const form = within(
    screen.getByRole("form", { name: copy.action.WRITE_OFF }),
  );
  await userEvent.type(
    form.getByLabelText(copy.reason),
    "Original cost approved.",
  );
  const save = form.getByRole("button", { name: copy.action.WRITE_OFF });
  await userEvent.click(save);
  expect(await form.findByLabelText(copy.password)).toBeVisible();
  expect(save).toBeDisabled();
  await userEvent.type(form.getByLabelText(copy.password), "fixture-password");
  await userEvent.click(form.getByRole("button", { name: copy.verify }));
  expect(submit).toHaveBeenCalledTimes(1);
  await userEvent.click(save);
  expect(await screen.findByText(copy.saved)).toBeVisible();
  expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0]);
  expect(submit.mock.calls[1][0]).not.toHaveProperty("password");
});

it("waits for refreshed custody before telling the receiver that the report is saved", async () => {
  let finish!: () => void
  const refreshing = new Promise<void>(resolve => { finish = resolve })
  const refresh = jest.fn(() => refreshing)
  ;(executeTransferShortage as jest.Mock).mockResolvedValue({success:true, data:{updatedAt:"2026-11-20T14:15:00Z"}})
  mount(true, [], refresh)
  await userEvent.click(await screen.findByRole("button", {name:copy.action.REPORT}))
  const form = within(screen.getByRole("form",{name:copy.action.REPORT}))
  await userEvent.type(form.getByLabelText(copy.reason),"Missing")
  await userEvent.click(form.getByRole("button",{name:copy.action.REPORT}))
  expect(refresh).toHaveBeenCalledWith("2026-11-20T14:15:00Z")
  expect(screen.queryByText(copy.saved)).toBeNull()
  finish()
  expect(await screen.findByText(copy.saved)).toBeVisible()
})
