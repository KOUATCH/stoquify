import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  createReviewedShortageDraft,
  getShortageDraftOptions,
} from "@/actions/inventory/siteShortageReviewActions";
import type {
  SiteShortageDraft,
  SiteShortageFirmingView,
} from "@/types/siteShortageFirming";
import { SiteShortageDraftPanel } from "../SiteShortageDraftPanel";
import { ErrorCategory, ErrorSeverity } from "@/lib/error-handling/types";

jest.mock("@/i18n/navigation", () => ({
  Link: ({
    href,
    locale,
    children,
  }: {
    href: string;
    locale: string;
    children: React.ReactNode;
  }) => <a href={"/" + locale + href}>{children}</a>,
}));
jest.mock("@/actions/inventory/siteShortageReviewActions", () => ({
  createReviewedShortageDraft: jest.fn(),
  getShortageDraftOptions: jest.fn(),
}));
const load = jest.mocked(getShortageDraftOptions),
  create = jest.mocked(createReviewedShortageDraft);
const view: SiteShortageFirmingView = {
  review: {
    organizationId: "org",
    itemId: "item",
    locationId: "dest",
    reviewedBy: "planner",
    asOf: "2026-11-21T12:00:00Z",
    revision: "revision",
    state: "SHORTFALL",
    policy: { source: "ITEM_DEFAULT", revision: 2, threshold: 10 },
    configuredOrderQuantity: 12,
    available: 2,
    reserved: 0,
    purchaseDue: 4,
    projectedAvailable: 6,
    shortfall: 4,
    transferInTransit: 0,
    held: 3,
    rejected: 1,
    transferUncertain: 0,
    unassignedPurchase: null,
  },
  enabled: true,
  currency: "XAF",
  previousDecisionId: null,
  active: null,
  history: [],
  canPurchase: true,
  canTransfer: true,
  suppliers: [{ id: "supplier", name: "Supplier A" }],
  sources: [{ id: "source", name: "Depot A", available: 20 }],
};
const draft: SiteShortageDraft = {
  id: "decision",
  kind: "TRANSFER",
  documentId: "doc",
  documentNumber: "TR-1",
  quantity: "4",
  actorId: "planner",
  createdAt: view.review.asOf,
  documentStatus: "DRAFT",
  state: "PENDING",
};
function panel() {
  return render(
    <SiteShortageDraftPanel
      locale="en"
      review={view.review}
      onReview={() => {}}
    />,
  );
}
async function open() {
  fireEvent.click(screen.getByRole("button", { name: "Review draft options" }));
  return await screen.findByRole("combobox", { name: "Draft type" });
}
beforeEach(() => {
  load.mockReset();
  create.mockReset();
  sessionStorage.clear();
  Object.defineProperty(global.crypto, "randomUUID", {
    configurable: true,
    value: () => "398dd971-eba3-4b0d-8607-9ec7751f2096",
  });
});

it("recovers the original transfer request after reload, including with new drafts paused", async () => {
  load.mockResolvedValue({ success: true, data: view });
  create.mockRejectedValueOnce(new Error("response lost"));
  const first = panel();
  fireEvent.change(await open(), { target: { value: "TRANSFER" } });
  fireEvent.change(screen.getByLabelText("Source site"), {
    target: { value: "source" },
  });
  fireEvent.change(screen.getByLabelText("Proposed quantity"), {
    target: { value: "4" },
  });
  fireEvent.change(screen.getByLabelText("Expected date"), {
    target: { value: "2027-04-01" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Create reviewed draft" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Retry the original request",
  );
  const original = create.mock.calls[0][0];
  expect(original).toMatchObject({
    kind: "TRANSFER",
    quantity: "4",
    expectedRevision: "revision",
    previousDecisionId: null,
    fromLocationId: "source",
  });
  first.unmount();
  load.mockResolvedValue({
    success: true,
    data: { ...view, active: draft, enabled: false, history: [draft] },
  });
  create.mockResolvedValue({
    success: true,
    data: { decision: draft, replayed: true },
  });
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Review draft options" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Retry original request" }),
  );
  expect(await screen.findByRole("status")).toHaveTextContent("TR-1");
  expect(create.mock.calls[1][0]).toEqual(original);
  expect(await screen.findByRole("link", { name: "TR-1" })).toHaveAttribute(
    "href",
    "/en/dashboard/inventory/transfers/doc",
  );
  expect(
    screen.queryByRole("button", { name: "Create reviewed draft" }),
  ).toBeNull();
});

it("requires a new review after a conflict; the next purchase draft records the cancelled predecessor", async () => {
  load.mockResolvedValueOnce({ success: true, data: view });
  create.mockResolvedValueOnce({
    success: false,
    error: {
      status: 409,
      id: "conflict",
      code: "CONFLICT",
      message: "Review changed",
      userMessage: "Review changed",
      category: ErrorCategory.BUSINESS_RULE,
      severity: ErrorSeverity.LOW,
      recoverable: true,
      retryable: false,
    },
  });
  panel();
  await open();
  function fillAndSubmit() {
    fireEvent.change(screen.getByLabelText("Supplier", { exact: true }), {
      target: { value: "supplier" },
    });
    fireEvent.change(screen.getByLabelText("Unit price (XAF)"), {
      target: { value: "100" },
    });
    fireEvent.change(screen.getByLabelText("Tax (%)"), {
      target: { value: "0" },
    });
    fireEvent.change(screen.getByLabelText("Expected date"), {
      target: { value: "2027-04-01" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Create reviewed draft" }),
    );
  }
  fillAndSubmit();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Review the draft options again",
  );
  expect(
    screen.queryByRole("button", { name: "Create reviewed draft" }),
  ).toBeNull();
  load.mockResolvedValue({
    success: true,
    data: {
      ...view,
      previousDecisionId: "decision",
      history: [{ ...draft, state: "CANCELLED" }],
      review: { ...view.review, revision: "revised" },
    },
  });
  create.mockResolvedValue({
    success: true,
    data: {
      decision: { ...draft, kind: "PURCHASE_ORDER", documentNumber: "PO-2" },
      replayed: false,
    },
  });
  await open();
  expect(within(screen.getByRole("list")).getByText(/Cancelled/)).toBeVisible();
  fillAndSubmit();
  expect(await screen.findByRole("status")).toHaveTextContent("PO-2");
  expect(create.mock.calls[1][0]).toMatchObject({
    kind: "PURCHASE_ORDER",
    expectedRevision: "revised",
    previousDecisionId: "decision",
    expectedCurrency: "XAF",
    unitPrice: "100",
    taxRate: "0",
  });
});

it("limits a read-only planner to the review and rejects an options response from another tenant", async () => {
  load
    .mockResolvedValueOnce({
      success: true,
      data: { ...view, canPurchase: false, canTransfer: false },
    })
    .mockResolvedValueOnce({
      success: true,
      data: { ...view, review: { ...view.review, organizationId: "another" } },
    });
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Review draft options" }));
  expect(await screen.findByText(/additional access/)).toBeVisible();
  expect(screen.queryByLabelText("Draft type")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review draft options" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "could not be loaded",
  );
  expect(screen.queryByLabelText("Draft type")).toBeNull();
  expect(create).not.toHaveBeenCalled();
});
