import {
  AccountingPostingPurpose,
  AccountingSourceType,
  PostingRuleAmountSource,
  PostingRuleLineSide,
  type Prisma,
} from "@prisma/client";

export type DefaultPostingRuleLineTemplate = {
  lineNumber: number;
  side: PostingRuleLineSide;
  mappingKey: string;
  amountSource: PostingRuleAmountSource;
  condition?: Prisma.InputJsonValue | null;
  description: string;
};

export type DefaultPostingRuleTemplate = {
  code: string;
  nameEn: string;
  nameFr: string;
  descriptionEn: string;
  descriptionFr: string;
  sourceType: AccountingSourceType;
  postingPurpose: AccountingPostingPurpose;
  priority: number;
  lines: DefaultPostingRuleLineTemplate[];
};

export const DEFAULT_POS_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  {
    code: "POS-SALE-COMPLETION",
    nameEn: "POS sale completion",
    nameFr: "Validation vente POS",
    descriptionEn:
      "Recognizes completed POS sales, output VAT, and inventory cost when available.",
    descriptionFr:
      "Comptabilise les ventes POS validees, la TVA collectee et le cout du stock si disponible.",
    sourceType: AccountingSourceType.POS_SALE,
    postingPurpose: AccountingPostingPurpose.SALE_COMPLETION,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "ACCOUNTS_RECEIVABLE",
        amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
        description: "Recognize customer receivable",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "SALES_REVENUE",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        description: "Recognize sales revenue",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "OUTPUT_VAT",
        amountSource: PostingRuleAmountSource.TAX_AMOUNT,
        description: "Recognize output VAT",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "COGS",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Recognize cost of goods sold",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Relieve inventory asset",
      },
    ],
  },
  {
    code: "POS-PAYMENT-RECEIPT",
    nameEn: "POS payment receipt",
    nameFr: "Encaissement POS",
    descriptionEn:
      "Clears customer receivables through the captured POS tender or clearing account.",
    descriptionFr:
      "Solde les creances clients par le moyen d'encaissement ou le compte de transit POS.",
    sourceType: AccountingSourceType.POS_PAYMENT,
    postingPurpose: AccountingPostingPurpose.PAYMENT_RECEIPT,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CASH" },
        description: "Receive cash tender",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CARD_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CARD" },
        description: "Receive card tender into clearing",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "MOBILE_MONEY" },
        description: "Receive mobile money tender into clearing",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "BANK_TRANSFER" },
        description: "Receive bank transfer tender",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CHEQUE_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CHEQUE" },
        description: "Receive cheque tender into clearing",
      },
      {
        lineNumber: 6,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "STORE_CREDIT_LIABILITY",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "STORE_CREDIT" },
        description: "Apply store credit liability",
      },
      {
        lineNumber: 7,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "ACCOUNTS_RECEIVABLE",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Clear customer receivable",
      },
    ],
  },
  {
    code: "POS-REFUND",
    nameEn: "POS refund",
    nameFr: "Remboursement POS",
    descriptionEn:
      "Reverses POS sale revenue, output VAT, inventory cost, and the refunded tender amount.",
    descriptionFr:
      "Extourne le chiffre d'affaires POS, la TVA collectee, le cout du stock et le montant rembourse.",
    sourceType: AccountingSourceType.POS_REFUND,
    postingPurpose: AccountingPostingPurpose.REFUND,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "SALES_REVENUE",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        description: "Reverse sales revenue",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "OUTPUT_VAT",
        amountSource: PostingRuleAmountSource.TAX_AMOUNT,
        description: "Reverse output VAT",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Restore inventory asset",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "COGS",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Reverse cost of goods sold",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CASH" },
        description: "Refund cash tender",
      },
      {
        lineNumber: 6,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CARD_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CARD" },
        description: "Refund card tender from clearing",
      },
      {
        lineNumber: 7,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "MOBILE_MONEY" },
        description: "Refund mobile money tender from clearing",
      },
      {
        lineNumber: 8,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "BANK_TRANSFER" },
        description: "Refund bank transfer tender",
      },
      {
        lineNumber: 9,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CHEQUE_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CHEQUE" },
        description: "Refund cheque tender from clearing",
      },
      {
        lineNumber: 10,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "STORE_CREDIT_LIABILITY",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "STORE_CREDIT" },
        description: "Restore store credit liability",
      },
    ],
  },
  {
    code: "POS-VOID",
    nameEn: "POS sale void",
    nameFr: "Annulation vente POS",
    descriptionEn:
      "Voids a completed POS sale by reversing sale recognition, inventory cost, and tender settlement.",
    descriptionFr:
      "Annule une vente POS validee en extournant la vente, le cout du stock et le reglement.",
    sourceType: AccountingSourceType.POS_VOID,
    postingPurpose: AccountingPostingPurpose.VOID,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "SALES_REVENUE",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        description: "Void sales revenue",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "OUTPUT_VAT",
        amountSource: PostingRuleAmountSource.TAX_AMOUNT,
        description: "Void output VAT",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Restore inventory asset",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "COGS",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Void cost of goods sold",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CASH" },
        description: "Void cash tender",
      },
      {
        lineNumber: 6,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CARD_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CARD" },
        description: "Void card tender from clearing",
      },
      {
        lineNumber: 7,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "MOBILE_MONEY" },
        description: "Void mobile money tender from clearing",
      },
      {
        lineNumber: 8,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "BANK_TRANSFER" },
        description: "Void bank transfer tender",
      },
      {
        lineNumber: 9,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CHEQUE_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CHEQUE" },
        description: "Void cheque tender from clearing",
      },
      {
        lineNumber: 10,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "STORE_CREDIT_LIABILITY",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "STORE_CREDIT" },
        description: "Void store credit tender",
      },
      {
        lineNumber: 11,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "ACCOUNTS_RECEIVABLE",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CREDIT" },
        description: "Void on-account receivable",
      },
    ],
  },
];

export const DEFAULT_DELIVERY_ORDER_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  {
    code: "DELIVERY-GOODS-ISSUE",
    nameEn: "Delivery goods issue",
    nameFr: "Sortie de marchandises livraison",
    descriptionEn: "Recognizes COGS and inventory relief when reserved goods physically leave the location.",
    descriptionFr: "Comptabilise le cout des ventes et la sortie de stock lors de la livraison physique.",
    sourceType: AccountingSourceType.DELIVERY_GOODS_ISSUE,
    postingPurpose: AccountingPostingPurpose.GOODS_ISSUE,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "COGS",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Recognize delivered-goods cost",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Relieve delivered inventory",
      },
    ],
  },
  {
    code: "DELIVERY-SALES-INVOICE",
    nameEn: "Delivery sales invoice",
    nameFr: "Facture client sur livraison",
    descriptionEn: "Recognizes AR, revenue, and output VAT only for quantities already delivered.",
    descriptionFr: "Comptabilise la creance, le produit et la TVA uniquement sur les quantites livrees.",
    sourceType: AccountingSourceType.DELIVERY_INVOICE,
    postingPurpose: AccountingPostingPurpose.SALES_INVOICE,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "ACCOUNTS_RECEIVABLE",
        amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
        description: "Recognize delivery customer receivable",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "SALES_REVENUE",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        description: "Recognize delivered-goods revenue",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "OUTPUT_VAT",
        amountSource: PostingRuleAmountSource.TAX_AMOUNT,
        description: "Recognize delivery output VAT",
      },
    ],
  },
];

const DEFAULT_GOODS_RECEIPT_POSTING_RULE: DefaultPostingRuleTemplate = {
  code: "AP-GOODS-RECEIPT",
  nameEn: "Goods receipt accrual",
  nameFr: "Écriture de réception fournisseur",
  descriptionEn: "Recognizes the accepted inventory cost and the goods-received accrual until the supplier invoice is posted.",
  descriptionFr: "Comptabilise le coût du stock réceptionné et la dette pour marchandises reçues non facturées jusqu’à la comptabilisation de la facture fournisseur.",
  sourceType: AccountingSourceType.GOODS_RECEIPT,
  postingPurpose: AccountingPostingPurpose.GOODS_RECEIPT,
  priority: 10,
  lines: [
    {
      lineNumber: 1,
      side: PostingRuleLineSide.DEBIT,
      mappingKey: "INVENTORY",
      amountSource: PostingRuleAmountSource.COST_AMOUNT,
      description: "Recognize accepted inventory cost",
    },
    {
      lineNumber: 2,
      side: PostingRuleLineSide.CREDIT,
      mappingKey: "GRNI",
      amountSource: PostingRuleAmountSource.COST_AMOUNT,
      description: "Accrue goods received but not invoiced",
    },
  ],
};

export const DEFAULT_AP_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  {
    code: "AP-SUPPLIER-INVOICE",
    nameEn: "Supplier invoice posting",
    nameFr: "Comptabilisation facture fournisseur",
    descriptionEn:
      "Clears verified receipt accruals, recognizes unposted received inventory and price differences, and records input VAT and supplier payables.",
    descriptionFr:
      "Solde les réceptions comptabilisées, comptabilise le stock non encore reconnu et les écarts de prix, la TVA déductible et la dette fournisseur.",
    sourceType: AccountingSourceType.SUPPLIER_INVOICE,
    postingPurpose: AccountingPostingPurpose.SUPPLIER_INVOICE,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        condition: { receiptRecognition: "LEGACY" },
        description: "Recognize received inventory before supplier settlement",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "INPUT_VAT",
        amountSource: PostingRuleAmountSource.TAX_AMOUNT,
        description: "Recognize deductible input VAT",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "ACCOUNTS_PAYABLE",
        amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
        description: "Recognize supplier payable",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { receiptRecognition: "ACCRUAL" },
        description: "Recognize only invoice lines without a verified receipt accrual",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "GRNI",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        condition: { receiptRecognition: "ACCRUAL" },
        description: "Clear the allocated receipt accrual at receipt cost",
      },
      {
        lineNumber: 6,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "INVENTORY_VARIANCE",
        amountSource: PostingRuleAmountSource.VARIANCE_AMOUNT,
        condition: { receiptRecognition: "ACCRUAL", receiptVarianceDirection: "DEBIT" },
        description: "Recognize an invoice price increase against receipt cost",
      },
      {
        lineNumber: 7,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "INVENTORY_VARIANCE",
        amountSource: PostingRuleAmountSource.VARIANCE_AMOUNT,
        condition: { receiptRecognition: "ACCRUAL", receiptVarianceDirection: "CREDIT" },
        description: "Recognize an invoice price reduction against receipt cost",
      },
    ],
  },
  {
    code: "AP-SUPPLIER-PAYMENT",
    nameEn: "Supplier payment settlement",
    nameFr: "Reglement fournisseur",
    descriptionEn:
      "Clears supplier payables through the released payment rail or clearing account.",
    descriptionFr:
      "Solde la dette fournisseur par le moyen de paiement ou le compte de transit libere.",
    sourceType: AccountingSourceType.SUPPLIER_PAYMENT,
    postingPurpose: AccountingPostingPurpose.SUPPLIER_PAYMENT,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "ACCOUNTS_PAYABLE",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Clear supplier payable",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "BANK_TRANSFER" },
        description: "Release bank transfer to supplier",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CASH" },
        description: "Release cash payment to supplier",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "MOBILE_MONEY" },
        description: "Release mobile money payment to supplier",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CARD_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CARD" },
        description: "Release card-funded supplier payment through clearing",
      },
      {
        lineNumber: 6,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CHEQUE_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CHEQUE" },
        description: "Release cheque payment to supplier",
      },
    ],
  },
  {
    code: "AP-PURCHASE-RETURN",
    nameEn: "Purchase return posting",
    nameFr: "Comptabilisation retour fournisseur",
    descriptionEn:
      "Relieves returned inventory against an invoiced supplier claim or uninvoiced goods-received liability.",
    descriptionFr:
      "Sort le stock retourne contre une creance fournisseur facturee ou une dette de reception non facturee.",
    sourceType: AccountingSourceType.PURCHASE_RETURN,
    postingPurpose: AccountingPostingPurpose.PURCHASE_RETURN,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "SUPPLIER_RETURN_CLAIM",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        description: "Recognize the claim for invoiced goods returned to supplier",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "GRNI",
        amountSource: PostingRuleAmountSource.VARIANCE_AMOUNT,
        description: "Reverse goods received not invoiced for returned quantity",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "INVENTORY",
        amountSource: PostingRuleAmountSource.COST_AMOUNT,
        description: "Relieve returned inventory at source receipt cost",
      },
    ],
  },
  {
    code: "AP-SUPPLIER-CREDIT-NOTE",
    nameEn: "Supplier credit note posting",
    nameFr: "Comptabilisation avoir fournisseur",
    descriptionEn:
      "Clears supplier payable and the source-linked return claim, including deductible input VAT.",
    descriptionFr:
      "Solde la dette fournisseur et la creance de retour sourcee, TVA deductible comprise.",
    sourceType: AccountingSourceType.SUPPLIER_CREDIT_NOTE,
    postingPurpose: AccountingPostingPurpose.SUPPLIER_CREDIT_NOTE,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "ACCOUNTS_PAYABLE",
        amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
        description: "Reduce supplier payable with supplier-issued credit",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "SUPPLIER_RETURN_CLAIM",
        amountSource: PostingRuleAmountSource.NET_AMOUNT,
        description: "Clear the source-linked supplier return claim",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "INPUT_VAT",
        amountSource: PostingRuleAmountSource.TAX_AMOUNT,
        description: "Reverse deductible input VAT for credited goods",
      },
    ],
  },
  {
    code: "AP-SUPPLIER-INVOICE-CREDIT",
    nameEn: "Invoice-only supplier credit",
    nameFr: "Avoir fournisseur sans retour",
    descriptionEn: "Reduces supplier payable and offsets verified input tax and purchase price variance.",
    descriptionFr: "Réduit la dette fournisseur et ajuste la TVA et les écarts de prix d’achat vérifiés.",
    sourceType: AccountingSourceType.SUPPLIER_INVOICE_CREDIT,
    postingPurpose: AccountingPostingPurpose.SUPPLIER_INVOICE_CREDIT,
    priority: 10,
    lines: [
      { lineNumber: 1, side: PostingRuleLineSide.DEBIT, mappingKey: "ACCOUNTS_PAYABLE", amountSource: PostingRuleAmountSource.GROSS_AMOUNT, description: "Reduce the original supplier payable" },
      { lineNumber: 2, side: PostingRuleLineSide.CREDIT, mappingKey: "INVENTORY_VARIANCE", amountSource: PostingRuleAmountSource.NET_AMOUNT, description: "Recognize the supplier purchase price adjustment" },
      { lineNumber: 3, side: PostingRuleLineSide.CREDIT, mappingKey: "INPUT_VAT", amountSource: PostingRuleAmountSource.TAX_AMOUNT, description: "Adjust verified deductible input VAT" },
    ],
  },
];

export const DEFAULT_CUSTOMER_SETTLEMENT_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  {
    code: "AR-CUSTOMER-SETTLEMENT",
    nameEn: "Customer receivable settlement",
    nameFr: "Reglement creance client",
    descriptionEn:
      "Records a customer collection through the received payment rail and clears accounts receivable.",
    descriptionFr:
      "Comptabilise un encaissement client par le moyen de paiement recu et solde la creance client.",
    sourceType: AccountingSourceType.CUSTOMER_SETTLEMENT,
    postingPurpose: AccountingPostingPurpose.CUSTOMER_SETTLEMENT,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "BANK_TRANSFER" },
        description: "Receive customer bank transfer",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CASH" },
        description: "Receive customer cash payment",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "MOBILE_MONEY" },
        description: "Receive customer mobile money payment",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CARD_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CARD" },
        description: "Receive customer card payment",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CHEQUE_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CHEQUE" },
        description: "Receive customer cheque payment",
      },
      {
        lineNumber: 6,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "ACCOUNTS_RECEIVABLE",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Clear customer receivable",
      },
    ],
  },
];

export const DEFAULT_PAYROLL_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  {
    code: "PAYROLL-RUN",
    nameEn: "Payroll run posting",
    nameFr: "Comptabilisation paie",
    descriptionEn:
      "Recognizes gross payroll expense, employer charges, employee net payables, and statutory payroll liabilities.",
    descriptionFr:
      "Comptabilise les charges de personnel, les charges patronales, le net a payer et les dettes sociales/fiscales.",
    sourceType: AccountingSourceType.PAYROLL_RUN,
    postingPurpose: AccountingPostingPurpose.PAYROLL_RUN,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "PAYROLL_GROSS_EXPENSE",
        amountSource: PostingRuleAmountSource.GROSS_AMOUNT,
        description: "Recognize gross wages and salaries",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "PAYROLL_EMPLOYER_CHARGE_EXPENSE",
        amountSource: PostingRuleAmountSource.EMPLOYER_CHARGE_AMOUNT,
        description: "Recognize employer social and payroll charges",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "EMPLOYEE_PAYABLES",
        amountSource: PostingRuleAmountSource.NET_PAYABLE_AMOUNT,
        description: "Recognize employee net payable",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "PAYROLL_WITHHOLDING_PAYABLE",
        amountSource: PostingRuleAmountSource.EMPLOYEE_DEDUCTION_AMOUNT,
        description: "Recognize employee payroll tax and deduction liabilities",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "SOCIAL_CONTRIBUTIONS_PAYABLE",
        amountSource: PostingRuleAmountSource.EMPLOYER_CHARGE_AMOUNT,
        description: "Recognize employer social contribution liabilities",
      },
    ],
  },
  {
    code: "PAYROLL-PAYMENT",
    nameEn: "Payroll payment settlement",
    nameFr: "Reglement paie",
    descriptionEn:
      "Clears employee payables through the released payroll payment rail or clearing account.",
    descriptionFr:
      "Solde les dettes envers le personnel par le moyen de paiement ou le compte de transit.",
    sourceType: AccountingSourceType.PAYROLL_PAYMENT,
    postingPurpose: AccountingPostingPurpose.PAYROLL_PAYMENT,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "EMPLOYEE_PAYABLES",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Clear employee net payable",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "BANK_TRANSFER" },
        description: "Release bank payroll payment",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CASH" },
        description: "Release cash payroll payment",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "MOBILE_MONEY" },
        description: "Release mobile money payroll payment",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "CHEQUE_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { paymentMethod: "CHEQUE" },
        description: "Release cheque payroll payment",
      },
    ],
  },
  {
    code: "PAYROLL-EMPLOYEE-RECEIVABLE",
    nameEn: "Payroll employee receivable recognition",
    nameFr: "Constatation creance salariale",
    descriptionEn:
      "Reclasses negative payroll correction employee-payable balances into employee receivables.",
    descriptionFr:
      "Reclasse les soldes crediteurs issus des corrections de paie negatives en creances sur salaries.",
    sourceType: AccountingSourceType.PAYROLL_EMPLOYEE_BALANCE,
    postingPurpose: AccountingPostingPurpose.PAYROLL_EMPLOYEE_RECEIVABLE,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "EMPLOYEE_RECEIVABLES",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Recognize employee receivable from payroll correction",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "EMPLOYEE_PAYABLES",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Clear negative employee payable balance into receivable",
      },
    ],
  },
  {
    code: "PAYROLL-EMPLOYEE-BALANCE-SETTLEMENT",
    nameEn: "Payroll employee balance settlement",
    nameFr: "Reglement solde salarial",
    descriptionEn:
      "Settles employee receivables through repayment rails or approved future payroll deduction.",
    descriptionFr:
      "Solde les creances salariales par remboursement ou retenue de paie approuvee.",
    sourceType: AccountingSourceType.PAYROLL_EMPLOYEE_BALANCE_SETTLEMENT,
    postingPurpose:
      AccountingPostingPurpose.PAYROLL_EMPLOYEE_BALANCE_SETTLEMENT,
    priority: 10,
    lines: [
      {
        lineNumber: 1,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "CASH_ON_HAND",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { settlementMethod: "CASH" },
        description: "Receive employee cash repayment",
      },
      {
        lineNumber: 2,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "BANK",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { settlementMethod: "BANK_TRANSFER" },
        description: "Receive employee bank repayment",
      },
      {
        lineNumber: 3,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "MOBILE_MONEY_CLEARING",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { settlementMethod: "MOBILE_MONEY" },
        description: "Receive employee mobile-money repayment",
      },
      {
        lineNumber: 4,
        side: PostingRuleLineSide.DEBIT,
        mappingKey: "EMPLOYEE_PAYABLES",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        condition: { settlementMethod: "PAYROLL_DEDUCTION" },
        description:
          "Recover employee receivable through future payroll deduction",
      },
      {
        lineNumber: 5,
        side: PostingRuleLineSide.CREDIT,
        mappingKey: "EMPLOYEE_RECEIVABLES",
        amountSource: PostingRuleAmountSource.SOURCE_AMOUNT,
        description: "Clear employee receivable balance",
      },
    ],
  },
];

export const DEFAULT_INVENTORY_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  {
    code: "INVENTORY-ADJUSTMENT",
    nameEn: "Inventory adjustment",
    nameFr: "Ajustement de stock",
    descriptionEn: "Records stock gains and losses separately at their approved value using the inventory variance mapping.",
    descriptionFr: "Comptabilise séparément les gains et pertes de stock à leur valeur approuvée avec le compte d’écart de stock.",
    sourceType: AccountingSourceType.STOCK_ADJUSTMENT,
    postingPurpose: AccountingPostingPurpose.INVENTORY_ADJUSTMENT,
    priority: 10,
    lines: [
      { lineNumber: 1, side: PostingRuleLineSide.DEBIT, mappingKey: "INVENTORY", amountSource: PostingRuleAmountSource.SOURCE_AMOUNT, condition: { adjustmentDirection: "INCREASE" }, description: "Record inventory gain" },
      { lineNumber: 2, side: PostingRuleLineSide.CREDIT, mappingKey: "INVENTORY_VARIANCE", amountSource: PostingRuleAmountSource.SOURCE_AMOUNT, condition: { adjustmentDirection: "INCREASE" }, description: "Offset inventory gain" },
      { lineNumber: 3, side: PostingRuleLineSide.DEBIT, mappingKey: "INVENTORY_VARIANCE", amountSource: PostingRuleAmountSource.SOURCE_AMOUNT, condition: { adjustmentDirection: "DECREASE" }, description: "Record inventory loss" },
      { lineNumber: 4, side: PostingRuleLineSide.CREDIT, mappingKey: "INVENTORY", amountSource: PostingRuleAmountSource.SOURCE_AMOUNT, condition: { adjustmentDirection: "DECREASE" }, description: "Relieve inventory asset" },
    ],
  },
];

export const DEFAULT_POSTING_RULES: DefaultPostingRuleTemplate[] = [
  ...DEFAULT_POS_POSTING_RULES,
  ...DEFAULT_DELIVERY_ORDER_POSTING_RULES,
  DEFAULT_GOODS_RECEIPT_POSTING_RULE,
  ...DEFAULT_AP_POSTING_RULES,
  ...DEFAULT_CUSTOMER_SETTLEMENT_POSTING_RULES,
  ...DEFAULT_PAYROLL_POSTING_RULES,
  ...DEFAULT_INVENTORY_POSTING_RULES,
];
