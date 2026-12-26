import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  getSupplierReturnReview,
  getSupplierReturnQueue,
  sendSupplierReturnToFinance,
} from "@/actions/purchasing/supplier-payment-return.actions";
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions";
import type {
  SupplierPaymentReturnReview,
  SupplierPaymentReturnView,
} from "@/services/purchasing/supplier-payment-return.contracts";
import {
  SupplierPaymentReturnQueue,
  SupplierPaymentReturnReviewPanel,
} from "../SupplierPaymentReturnReviewPanel";

jest.mock("@/actions/purchasing/supplier-payment-return.actions", () => ({
  getSupplierReturnReview: jest.fn(),
  getSupplierReturnQueue: jest.fn(),
  sendSupplierReturnToFinance: jest.fn(),
}));
jest.mock("@/actions/security/step-up-auth.actions", () => ({
  stepUpWithPasswordAction: jest.fn(),
}));
const scope = { organizationId: "org", actorId: "treasurer", locale: "en" },
  identity = { organizationId: scope.organizationId, viewerId: scope.actorId };
const review: SupplierPaymentReturnReview = {
  id: "return",
  organizationId: "org",
  paymentId: "payment",
  paymentNumber: "PAY-100",
  supplierName: "Vendor A",
  status: "FINANCE_REVIEW",
  amount: "100.00",
  currency: "XAF",
  statementLineId: "credit",
  originalDebitLineId: "debit",
  originalReceiptId: "receipt",
  originalJournalId: "journal",
  originalPeriodId: "june",
  originalPeriodStatus: "CLOSED",
  originalPeriodName: "June",
  returnPeriodId: "july",
  returnPeriodName: "July",
  originalBankReference: "debit reference",
  originalBankTransactionId: "DEBIT-100",
  originalDebitAt: "2026-06-04T12:00:00.000Z",
  returnBankReference: "credit reference",
  returnTransactionId: "CREDIT-100",
  returnedAt: "2026-07-03T12:00:00.000Z",
  allocations: [
    { invoiceId: "invoice1", invoiceNumber: "INV-1", amount: "60.00" },
    { invoiceId: "invoice2", invoiceNumber: "INV-2", amount: "40.00" },
  ],
  actorId: "treasurer",
  actorName: "Treasurer One",
  recordedAt: "2026-07-03T14:00:00.000Z",
};
const view: SupplierPaymentReturnView = {
  enabled: true,
  paymentId: "payment",
  eligible: true,
  canPrepare: true,
  ambiguous: false,
  original: review,
  candidates: [
    {
      statementLineId: "credit",
      amount: "100.00",
      currency: "XAF",
      occurredAt: review.returnedAt,
      returnTransactionId: "CREDIT-100",
      revision: "rev",
    },
  ],
  review: null,
};
beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  Object.defineProperty(global.crypto, "randomUUID", {
    configurable: true,
    value: () => "b5b780e9-b45d-4a83-bf33-b86fb82cec24",
  });
});
const read = jest.mocked(getSupplierReturnReview),
  send = jest.mocked(sendSupplierReturnToFinance),
  list = jest.mocked(getSupplierReturnQueue);

it("shows distinct debit/credit evidence and holds the return after fresh password and exact network replay", async () => {
  read.mockResolvedValue({ success: true, data: view, ...identity });
  send
    .mockResolvedValueOnce({
      success: false,
      code: "FRESH_AUTH_REQUIRED",
      data: null,
    })
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce({
      success: true,
      data: { review, replayed: true },
      ...identity,
    });
  jest
    .mocked(stepUpWithPasswordAction)
    .mockResolvedValue({
      success: true,
      data: {
        verifiedAt: review.recordedAt,
        assuranceLevel: 1,
        method: "password",
      },
      error: null,
      code: null,
      retryAfterSeconds: null,
    });
  const element = (
    <SupplierPaymentReturnReviewPanel
      {...scope}
      paymentId="payment"
      currency="XAF"
    />
  );
  const first = render(element);
  fireEvent.click(screen.getByRole("button", { name: "Review bank return" }));
  await screen.findByText("DEBIT-100");
  expect(screen.getByText("60.00 XAF")).toBeVisible();
  fireEvent.change(
    screen.getByRole("combobox", { name: "Returned bank credit" }),
    { target: { value: "credit" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Send to Finance review" }),
  );
  fireEvent.change(await screen.findByLabelText("Current password"), {
    target: { value: "test-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Verify identity" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Retry the original request",
  );
  first.unmount();
  read.mockResolvedValueOnce({
    success: true,
    data: { ...view, enabled: false, review },
    ...identity,
  });
  render(element);
  fireEvent.click(screen.getByRole("button", { name: "Review bank return" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Retry original request" }),
  );
  const held = within(
    await screen.findByRole("region", {
      name: "Returned payment in Finance review",
    }),
  );
  expect(held.getByRole("status")).toHaveTextContent("Held for Finance review");
  expect(held.getByText("Controller")).toBeVisible();
  expect(held.getByText("Posting period").nextElementSibling).toHaveTextContent("Awaiting Controller decision");
  expect(held.getByText("Period of bank credit value date").nextElementSibling).toHaveTextContent("July");
  expect(held.getByText("CREDIT-100")).toBeVisible();
  expect(held.getByText("40.00 XAF")).toBeVisible();
  expect(held.getByText("journal")).toBeInTheDocument();
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(send.mock.calls[2]).toEqual(send.mock.calls[0]);
  expect(held.queryByRole("button", { name: /approve|post/i })).toBeNull();
}, 60000);

it("lets a read-only Finance user inspect allocations in French; clears held evidence on a scope mismatch", async () => {
  const finance = { ...scope, actorId: "finance", locale: "fr" };
  list
    .mockResolvedValueOnce({
      success: true,
      data: { rows: [review], nextCursor: null },
      organizationId: "org",
      viewerId: "finance",
    })
    .mockResolvedValueOnce({
      success: true,
      data: { rows: [review], nextCursor: null },
      organizationId: "another",
      viewerId: "finance",
    });
  render(<SupplierPaymentReturnQueue {...finance} />);
  fireEvent.click(screen.getByRole("button", { name: "Charger les retours" }));
  fireEvent.click(await screen.findByRole("button", { name: "PAY-100" }));
  const found = within(
    screen.getByRole("region", { name: "Retour en attente de la Finance" }),
  );
  expect(found.getByText("Contrôleur financier")).toBeVisible();
  expect(found.getByText("Période de comptabilisation").nextElementSibling).toHaveTextContent("En attente de la décision du contrôleur financier");
  expect(found.getByText("Période de la date de valeur du crédit bancaire").nextElementSibling).toHaveTextContent("July");
  expect(
    found.getByRole("region", { name: "Débit bancaire rapproché" }),
  ).toHaveTextContent("DEBIT-100");
  expect(
    found.getByRole("region", { name: "Crédit bancaire retourné" }),
  ).toHaveTextContent("CREDIT-100");
  fireEvent.click(screen.getByRole("button", { name: "Charger les retours" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText("INV-1")).toBeNull();
  expect(send).not.toHaveBeenCalled();
}, 60000);

it("removes bank and invoice evidence when the session expires at the password check", async () => {
  read.mockResolvedValue({ success: true, data: view, ...identity });
  send.mockResolvedValueOnce({
    success: false,
    code: "FRESH_AUTH_REQUIRED",
    data: null,
  });
  jest
    .mocked(stepUpWithPasswordAction)
    .mockResolvedValueOnce({
      success: false,
      code: "AUTH_REQUIRED",
      error: "Session expired",
      data: null,
      retryAfterSeconds: null,
    });
  render(
    <SupplierPaymentReturnReviewPanel
      {...scope}
      paymentId="payment"
      currency="XAF"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Review bank return" }));
  fireEvent.change(
    await screen.findByRole("combobox", { name: "Returned bank credit" }),
    { target: { value: "credit" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Send to Finance review" }),
  );
  fireEvent.change(await screen.findByLabelText("Current password"), {
    target: { value: "test-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Verify identity" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("does not permit");
  expect(screen.queryByText("INV-1")).toBeNull();
  expect(screen.queryByText("DEBIT-100")).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
}, 60000);
