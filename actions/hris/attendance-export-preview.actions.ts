"use server"

import { protect } from "@/services/_shared/protect"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { previewMappedAttendanceExport } from "@/services/hris/attendance-export-preview.service"

export const previewMappedAttendanceExportAction = protect({
  permission: "hris.people.manage",
  freshAuth: true,
  auditAllowed: false,
  auditResource: "AttendanceExportPreview",
  tenantGuard: "handler-derived",
  module: { moduleSlug: "payroll", surface: "hris.attendance.export.preview", accessIntent: "read", mode: "enforce", audit: false },
}, async (input: unknown, context) => {
  if (context.freshAuth?.claims.userId !== context.userId || context.freshAuth?.claims.tenantId !== context.orgId) {
    throw new ForbiddenError("Refresh your session before continuing.")
  }
  const fields = input && typeof input === "object" && !Array.isArray(input) ? input : {}
  return previewMappedAttendanceExport({ ...fields, organizationId: context.orgId, actorId: context.userId, actorPermissions: context.permissions })
})
