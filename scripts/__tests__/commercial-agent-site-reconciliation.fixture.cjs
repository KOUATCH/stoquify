// Synthetic stock counts and evidence for the Phase 6 DAILY-01 route.
function validReconciliation() {
  const lot = { batch: "BAKE-0312", expiry: "2025-03-19", serial: "" }
  return {
    baseUnit: "EA", tracking: { batch: true, expiry: true, serial: false },
    openingCountRef: "OPEN-0312", closingCountRef: "CLOSE-0312",
    counts: [{ ...lot, warehouseOpen: "100", warehouseClose: "0", saleableOpen: "0",
      saleableClose: "22", quarantineOpen: "0", quarantineClose: "3" }],
    dispatches: [{ reference: "DISPATCH-01", issuedAtUtc: "2025-03-12T09:00:00Z",
      lines: [{ ...lot, issued: "100", sold: "75", saleable: "22", quarantined: "3" }] }],
    handoverAtUtc: "2025-03-12T16:00:00Z", settlementRef: "DAILY-01", receiptRef: "HANDOVER-01",
    drawerRef: "SHIFT-0312", voucherRef: "VOUCHER-MARCH",
    custodyOpen: "0", custodyClose: "0", missing: "0",
    registerGross: "37500", signedReceipt: "37500", drawerOpen: "0", drawerClose: "37500", separateCash: "0",
    receivableDue: "0", clearingDue: "0", voucherPaid: "3500",
  }
}

module.exports = { validReconciliation }
