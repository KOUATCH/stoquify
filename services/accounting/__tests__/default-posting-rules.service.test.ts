import {
  AccountingPostingPurpose,
  AccountingSourceType,
  PostingRuleAmountSource,
  PostingRuleLineSide,
} from "@prisma/client";

import { db } from "@/prisma/db";
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors";

jest.mock("@/prisma/db", () => ({
  db: {
    $transaction: jest.fn(),
    chartOfAccount: { findMany: jest.fn() },
    ledgerAuditEvent: { create: jest.fn() },
    postingRule: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
  },
}));

import {
  ensureDefaultAPPostingRules,
  ensureDefaultDeliveryOrderPostingRule,
  ensureDefaultPayrollPostingRules,
  ensureDefaultPOSPostingRules,
  getDefaultDeliveryOrderPostingRuleTemplates,
  getDefaultPostingRuleTemplates,
  installAccountingSetupPostingRuleDefaults,
  listAccountingSetupPostingRuleDefaults,
} from "../default-posting-rules.service";

const mockTx = {
  chartOfAccount: { findMany: jest.fn() },
  ledgerAuditEvent: { create: jest.fn() },
  postingRule: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
};

it("separates delivery goods-issue cost posting from invoice AR and revenue posting", () => {
  const rules = getDefaultDeliveryOrderPostingRuleTemplates();

  expect(rules).toHaveLength(2);
  expect(rules[0]).toMatchObject({
    sourceType: "DELIVERY_GOODS_ISSUE",
    postingPurpose: "GOODS_ISSUE",
    lines: expect.arrayContaining([
      expect.objectContaining({ mappingKey: "COGS", amountSource: "COST_AMOUNT" }),
      expect.objectContaining({ mappingKey: "INVENTORY", amountSource: "COST_AMOUNT" }),
    ]),
  });
  expect(rules[1]).toMatchObject({
    sourceType: "DELIVERY_INVOICE",
    postingPurpose: "SALES_INVOICE",
    lines: expect.arrayContaining([
      expect.objectContaining({ mappingKey: "ACCOUNTS_RECEIVABLE", amountSource: "GROSS_AMOUNT" }),
      expect.objectContaining({ mappingKey: "SALES_REVENUE", amountSource: "NET_AMOUNT" }),
      expect.objectContaining({ mappingKey: "OUTPUT_VAT", amountSource: "TAX_AMOUNT" }),
    ]),
  });
});

const mappedAccounts = [
  "ACCOUNTS_RECEIVABLE",
  "SALES_REVENUE",
  "OUTPUT_VAT",
  "ACCOUNTS_PAYABLE",
  "GRNI",
  "SUPPLIER_RETURN_CLAIM",
  "INPUT_VAT",
  "COGS",
  "INVENTORY",
  "INVENTORY_VARIANCE",
  "CASH_ON_HAND",
  "CARD_CLEARING",
  "MOBILE_MONEY_CLEARING",
  "BANK",
  "CHEQUE_CLEARING",
  "STORE_CREDIT_LIABILITY",
  "PAYROLL_GROSS_EXPENSE",
  "PAYROLL_EMPLOYER_CHARGE_EXPENSE",
  "EMPLOYEE_PAYABLES",
  "EMPLOYEE_RECEIVABLES",
  "PAYROLL_WITHHOLDING_PAYABLE",
  "SOCIAL_CONTRIBUTIONS_PAYABLE",
].map((mappingKey, index) => ({
  id: `acct-${index + 1}`,
  code: String(400 + index),
  mappingKey,
  organizationId: "org-1",
  isActive: true,
  deletedAt: null,
  _count: { children: 0 },
}));

function resolveMappedAccounts(mappingKeys: string[], missing: string[] = []) {
  return mappedAccounts.filter(
    (account) =>
      mappingKeys.includes(account.mappingKey) &&
      !missing.includes(account.mappingKey),
  );
}

describe("reviewed Accounting Setup defaults", () => {
  const reviewRules = jest.mocked(db.postingRule.findMany);
  const transaction = db.$transaction as jest.Mock;
  const adjustmentCode = "INVENTORY-ADJUSTMENT";

  beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation(async (callback) => callback(mockTx));
    mockTx.postingRule.findMany.mockResolvedValue([]);
    mockTx.chartOfAccount.findMany.mockImplementation(async ({ where }) => resolveMappedAccounts(where.mappingKey.in));
    mockTx.postingRule.create.mockImplementation(async ({ data }) => ({ id: data.code, ...data, lines: data.lines.create }));
    mockTx.ledgerAuditEvent.create.mockResolvedValue({ id: "audit-1" });
  });

  it("offers an inventory default when only an expired, different rule exists", async () => {
    reviewRules.mockResolvedValue([
      { code: "retired", sourceType: "STOCK_ADJUSTMENT", postingPurpose: "INVENTORY_ADJUSTMENT", effectiveTo: new Date(0) },
      { code: "custom-receipt", sourceType: "GOODS_RECEIPT", postingPurpose: "GOODS_RECEIPT", effectiveTo: null },
    ] as never);

    await expect(listAccountingSetupPostingRuleDefaults("org-1")).resolves.toEqual([
      expect.objectContaining({ code: adjustmentCode }),
    ]);
    expect(reviewRules).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-1" }) }));
  });

  it("applies only the reviewed defaults in an audited transaction, effective at installation", async () => {
    mockTx.postingRule.findMany.mockResolvedValue([
      { code: "custom-receipt", sourceType: "GOODS_RECEIPT", postingPurpose: "GOODS_RECEIPT", effectiveTo: null },
    ]);

    await expect(installAccountingSetupPostingRuleDefaults("org-1", "actor-1", [adjustmentCode])).resolves.toEqual([adjustmentCode]);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(mockTx.postingRule.create).toHaveBeenCalledTimes(1);
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ code: adjustmentCode, organizationId: "org-1", effectiveFrom: expect.any(Date) }),
    }));
    expect(mockTx.ledgerAuditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ organizationId: "org-1", actorId: "actor-1", action: "DEFAULT_POSTING_RULE_ENSURE" }),
    });
  });

  it("rejects stale review if an existing rule already uses the default code", async () => {
    mockTx.postingRule.findMany.mockResolvedValue([
      { code: adjustmentCode, sourceType: "STOCK_ADJUSTMENT", postingPurpose: "INVENTORY_ADJUSTMENT", effectiveTo: new Date(0) },
    ]);

    await expect(installAccountingSetupPostingRuleDefaults("org-1", "actor-1", [adjustmentCode])).rejects.toBeInstanceOf(ConflictError);
    expect(mockTx.postingRule.create).not.toHaveBeenCalled();
  });
});

describe("default POS posting rules", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTx.postingRule.findFirst.mockResolvedValue(null);
    mockTx.postingRule.create.mockImplementation(
      async ({ data }: { data: any }) => ({
        id: data.id ?? `rule-${data.code}`,
        ...data,
        lines: data.lines.create.map((line: any, index: number) => ({
          id: `line-${data.code}-${index + 1}`,
          ...line,
        })),
      }),
    );
    mockTx.chartOfAccount.findMany.mockImplementation(
      async ({ where }: { where: any }) =>
        resolveMappedAccounts(where.mappingKey.in),
    );
    mockTx.ledgerAuditEvent.create.mockResolvedValue({ id: "audit-1" });
  });

  it("ensures only the posting rule required by the current delivery event", async () => {
    const rule = await ensureDefaultDeliveryOrderPostingRule(
      "org-1",
      {
        sourceType: AccountingSourceType.DELIVERY_GOODS_ISSUE,
        postingPurpose: AccountingPostingPurpose.GOODS_ISSUE,
      },
      "user-1",
      mockTx as never,
    );

    expect(rule).toMatchObject({ code: "DELIVERY-GOODS-ISSUE" });
    expect(mockTx.postingRule.create).toHaveBeenCalledTimes(1);
    expect(mockTx.postingRule.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ code: "DELIVERY-SALES-INVOICE" }),
      }),
    );
  });

  it("returns a typed business-rule failure for an unregistered delivery template", async () => {
    await expect(
      ensureDefaultDeliveryOrderPostingRule(
        "org-1",
        {
          sourceType: AccountingSourceType.POS_SALE,
          postingPurpose: AccountingPostingPurpose.SALE_COMPLETION,
        },
        "user-1",
        mockTx as never,
      ),
    ).rejects.toBeInstanceOf(BusinessRuleError);

    expect(mockTx.postingRule.findFirst).not.toHaveBeenCalled();
  });

  it("creates the sale, payment, refund, and void posting rules when they are missing", async () => {
    const rules = await ensureDefaultPOSPostingRules(
      "org-1",
      "user-1",
      mockTx as never,
    );

    expect(rules).toHaveLength(4);
    expect(mockTx.postingRule.create).toHaveBeenCalledTimes(4);
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "POS-SALE-COMPLETION",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "ACCOUNTS_RECEIVABLE",
                side: PostingRuleLineSide.DEBIT,
                amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "SALES_REVENUE",
                side: PostingRuleLineSide.CREDIT,
                amountSource: PostingRuleAmountSource.NET_AMOUNT,
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "POS-PAYMENT-RECEIPT",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "CARD_CLEARING",
                condition: { paymentMethod: "CARD" },
              }),
              expect.objectContaining({
                mappingKey: "MOBILE_MONEY_CLEARING",
                condition: { paymentMethod: "MOBILE_MONEY" },
              }),
              expect.objectContaining({
                mappingKey: "ACCOUNTS_RECEIVABLE",
                side: PostingRuleLineSide.CREDIT,
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "POS-REFUND",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "SALES_REVENUE",
                side: PostingRuleLineSide.DEBIT,
              }),
              expect.objectContaining({
                mappingKey: "CARD_CLEARING",
                side: PostingRuleLineSide.CREDIT,
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "POS-VOID",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "SALES_REVENUE",
                side: PostingRuleLineSide.DEBIT,
              }),
              expect.objectContaining({
                mappingKey: "ACCOUNTS_RECEIVABLE",
                condition: { paymentMethod: "CREDIT" },
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.ledgerAuditEvent.create).toHaveBeenCalledTimes(4);
  });

  it("validates existing rules instead of silently trusting stale mappings", async () => {
    mockTx.postingRule.findFirst
      .mockResolvedValueOnce({
        id: "sale-rule",
        code: "POS-SALE-COMPLETION",
        lines: [
          {
            lineNumber: 1,
            side: PostingRuleLineSide.DEBIT,
            mappingKey: "ACCOUNTS_RECEIVABLE",
            amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
          },
          {
            lineNumber: 2,
            side: PostingRuleLineSide.CREDIT,
            mappingKey: "SALES_REVENUE",
            amountSource: PostingRuleAmountSource.NET_AMOUNT,
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "payment-rule",
        code: "POS-PAYMENT-RECEIPT",
        lines: [
          {
            lineNumber: 1,
            side: PostingRuleLineSide.DEBIT,
            mappingKey: "CASH_ON_HAND",
            amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
          },
          {
            lineNumber: 2,
            side: PostingRuleLineSide.CREDIT,
            mappingKey: "ACCOUNTS_RECEIVABLE",
            amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "refund-rule",
        code: "POS-REFUND",
        lines: [
          {
            lineNumber: 1,
            side: PostingRuleLineSide.DEBIT,
            mappingKey: "SALES_REVENUE",
            amountSource: PostingRuleAmountSource.NET_AMOUNT,
          },
          {
            lineNumber: 2,
            side: PostingRuleLineSide.CREDIT,
            mappingKey: "CARD_CLEARING",
            amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "void-rule",
        code: "POS-VOID",
        lines: [
          {
            lineNumber: 1,
            side: PostingRuleLineSide.DEBIT,
            mappingKey: "SALES_REVENUE",
            amountSource: PostingRuleAmountSource.NET_AMOUNT,
          },
          {
            lineNumber: 2,
            side: PostingRuleLineSide.CREDIT,
            mappingKey: "CARD_CLEARING",
            amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
          },
        ],
      });

    await expect(
      ensureDefaultPOSPostingRules("org-1", "user-1", mockTx as never),
    ).resolves.toHaveLength(4);

    expect(mockTx.postingRule.create).not.toHaveBeenCalled();
    expect(mockTx.chartOfAccount.findMany).toHaveBeenCalledTimes(4);
  });

  it("fails fast when a required clearing account mapping is missing", async () => {
    mockTx.chartOfAccount.findMany.mockImplementation(
      async ({ where }: { where: any }) =>
        resolveMappedAccounts(where.mappingKey.in, ["CARD_CLEARING"]),
    );

    await expect(
      ensureDefaultPOSPostingRules("org-1", "user-1", mockTx as never),
    ).rejects.toThrow(/CARD_CLEARING/);
  });

  it("exposes balanced AP invoice and supplier payment recipes for accounting readiness", async () => {
    const apRules = await ensureDefaultAPPostingRules(
      "org-1",
      "user-1",
      mockTx as never,
    );

    expect(apRules).toHaveLength(4);
    expect(getDefaultPostingRuleTemplates().map((rule) => rule.code)).toEqual(
      expect.arrayContaining([
        "AP-SUPPLIER-INVOICE",
        "AP-SUPPLIER-PAYMENT",
        "AP-PURCHASE-RETURN",
        "AP-SUPPLIER-CREDIT-NOTE",
      ]),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "AP-SUPPLIER-INVOICE",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "INVENTORY",
                side: PostingRuleLineSide.DEBIT,
                amountSource: PostingRuleAmountSource.NET_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "INPUT_VAT",
                side: PostingRuleLineSide.DEBIT,
                amountSource: PostingRuleAmountSource.TAX_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "ACCOUNTS_PAYABLE",
                side: PostingRuleLineSide.CREDIT,
                amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "AP-PURCHASE-RETURN",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({ mappingKey: "SUPPLIER_RETURN_CLAIM", side: PostingRuleLineSide.DEBIT }),
              expect.objectContaining({ mappingKey: "GRNI", side: PostingRuleLineSide.DEBIT }),
              expect.objectContaining({ mappingKey: "INVENTORY", side: PostingRuleLineSide.CREDIT }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "AP-SUPPLIER-CREDIT-NOTE",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({ mappingKey: "ACCOUNTS_PAYABLE", side: PostingRuleLineSide.DEBIT }),
              expect.objectContaining({ mappingKey: "SUPPLIER_RETURN_CLAIM", side: PostingRuleLineSide.CREDIT }),
              expect.objectContaining({ mappingKey: "INPUT_VAT", side: PostingRuleLineSide.CREDIT }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "AP-SUPPLIER-PAYMENT",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "ACCOUNTS_PAYABLE",
                side: PostingRuleLineSide.DEBIT,
              }),
              expect.objectContaining({
                mappingKey: "BANK",
                condition: { paymentMethod: "BANK_TRANSFER" },
              }),
              expect.objectContaining({
                mappingKey: "MOBILE_MONEY_CLEARING",
                condition: { paymentMethod: "MOBILE_MONEY" },
              }),
            ]),
          }),
        }),
      }),
    );
  });

  it("exposes balanced payroll run and payroll payment recipes for accounting readiness", async () => {
    const payrollRules = await ensureDefaultPayrollPostingRules(
      "org-1",
      "user-1",
      mockTx as never,
    );

    expect(payrollRules).toHaveLength(4);
    expect(getDefaultPostingRuleTemplates().map((rule) => rule.code)).toEqual(
      expect.arrayContaining([
        "PAYROLL-RUN",
        "PAYROLL-PAYMENT",
        "PAYROLL-EMPLOYEE-RECEIVABLE",
        "PAYROLL-EMPLOYEE-BALANCE-SETTLEMENT",
      ]),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "PAYROLL-RUN",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "PAYROLL_GROSS_EXPENSE",
                side: PostingRuleLineSide.DEBIT,
                amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "PAYROLL_EMPLOYER_CHARGE_EXPENSE",
                side: PostingRuleLineSide.DEBIT,
                amountSource: PostingRuleAmountSource.EMPLOYER_CHARGE_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "EMPLOYEE_PAYABLES",
                side: PostingRuleLineSide.CREDIT,
                amountSource: PostingRuleAmountSource.NET_PAYABLE_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "PAYROLL_WITHHOLDING_PAYABLE",
                side: PostingRuleLineSide.CREDIT,
                amountSource: PostingRuleAmountSource.EMPLOYEE_DEDUCTION_AMOUNT,
              }),
              expect.objectContaining({
                mappingKey: "SOCIAL_CONTRIBUTIONS_PAYABLE",
                side: PostingRuleLineSide.CREDIT,
                amountSource: PostingRuleAmountSource.EMPLOYER_CHARGE_AMOUNT,
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "PAYROLL-PAYMENT",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "EMPLOYEE_PAYABLES",
                side: PostingRuleLineSide.DEBIT,
              }),
              expect.objectContaining({
                mappingKey: "BANK",
                condition: { paymentMethod: "BANK_TRANSFER" },
              }),
              expect.objectContaining({
                mappingKey: "MOBILE_MONEY_CLEARING",
                condition: { paymentMethod: "MOBILE_MONEY" },
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "PAYROLL-EMPLOYEE-RECEIVABLE",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "EMPLOYEE_RECEIVABLES",
                side: PostingRuleLineSide.DEBIT,
              }),
              expect.objectContaining({
                mappingKey: "EMPLOYEE_PAYABLES",
                side: PostingRuleLineSide.CREDIT,
              }),
            ]),
          }),
        }),
      }),
    );
    expect(mockTx.postingRule.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: "PAYROLL-EMPLOYEE-BALANCE-SETTLEMENT",
          lines: expect.objectContaining({
            create: expect.arrayContaining([
              expect.objectContaining({
                mappingKey: "EMPLOYEE_RECEIVABLES",
                side: PostingRuleLineSide.CREDIT,
              }),
              expect.objectContaining({
                mappingKey: "EMPLOYEE_PAYABLES",
                condition: { settlementMethod: "PAYROLL_DEDUCTION" },
              }),
              expect.objectContaining({
                mappingKey: "BANK",
                condition: { settlementMethod: "BANK_TRANSFER" },
              }),
            ]),
          }),
        }),
      }),
    );
  });
});
