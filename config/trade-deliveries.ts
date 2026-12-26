export const tradeDeliveryPath = "/dashboard/sales/deliveries"
export const tradeDeliveryPermissions = [
  "sales.orders.read", "sales.orders.create", "sales.orders.update", "inventory.levels.adjust", "accounting.journal.post",
] as const

export const deliveryCreditHoldLabels = {
  CREDIT_LIMIT: ["Credit limit reached", "Plafond de crédit atteint"],
  CUSTOMER_INACTIVE: ["Customer inactive", "Client inactif"],
  CURRENCY_CHANGED: ["Currency changed", "Devise modifiée"],
  NO_CHARGE_ORDER: [
    "This order totals zero. For a paid sale, correct the item price, cancel this draft and create a replacement order.",
    "Le total est nul. Pour une vente payante, corrigez le prix de l’article, annulez ce brouillon et recréez la commande.",
  ],
} as const
