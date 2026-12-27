import "server-only";
import { requireAllPermissions } from "@/lib/security/rbac";
import { requireSession } from "@/lib/security/auth-session";
import { ForbiddenError } from "@/services/_shared/action-errors";

export async function supplierReconciliationScope(
  operation: "read" | "propose" | "decide",
) {
  const permissions = [
    "payments.reconciliation.read",
    "accounting.journal.read",
  ];
  if (operation !== "read")
    permissions.push("payments.reconciliation.exception.resolve");
  if (operation === "decide") permissions.push("payments.reconciliation.sign");
  const actor = await requireAllPermissions(permissions, {
    resource: "SupplierPayment",
  });
  const { claims } = await requireSession();
  if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId)
    throw new ForbiddenError("Current payment workspace identity is required.");
  return {
    organizationId: actor.orgId,
    actorId: actor.userId,
    sessionId: claims.sessionId,
    sessionToken: claims.sessionToken,
  };
}
