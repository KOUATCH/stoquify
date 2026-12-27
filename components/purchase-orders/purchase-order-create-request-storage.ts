export function purchaseOrderCreateRequestKey(organizationId: string, actorId: string, kind: "form" | "authoring") {
  return `purchase-create:${organizationId}:${actorId}${kind === "authoring" ? ":authoring" : ""}`
}
