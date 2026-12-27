/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { HrisAttendanceExportPreview } from "../HrisAttendanceExportPreview"
import { ATTENDANCE_EXPORT_MAPPING_HEADER, ATTENDANCE_EXPORT_PREVIEW_HEADER } from "@/services/hris/attendance-export-preview.contracts"

test("presents an attendance exception and clears stale review when inputs change", async () => {
  const request = jest.fn().mockResolvedValue({ success: true, status: 200, error: null, data: { rows: [{
    line: 2, externalEmployeeId: "fixture-external", employeeNumber: null, workDate: "2026-11-23", issues: ["MISSING_MAPPING"], observation: null,
  }] } })
  render(<HrisAttendanceExportPreview locale="fr" request={request} />)
  fireEvent.click(screen.getByText("Vérifier un export de présences avec correspondances"))
  fireEvent.change(screen.getByLabelText("Code du site"), { target: { value: "fixture-site" } })
  fireEvent.change(screen.getByLabelText("Fuseau horaire"), { target: { value: "Africa/Douala" } })
  fireEvent.change(screen.getByLabelText(/CSV des correspondances salariés/), { target: { value: ATTENDANCE_EXPORT_MAPPING_HEADER } })
  fireEvent.change(screen.getByLabelText(/CSV des présences quotidiennes/), { target: { value: ATTENDANCE_EXPORT_PREVIEW_HEADER } })
  fireEvent.click(screen.getByRole("button", { name: "Prévisualiser les présences" }))
  expect(await screen.findByText(/Correspondance salarié manquante/)).toBeInTheDocument()
  expect(request).toHaveBeenCalledWith({ siteCode: "fixture-site", timezone: "Africa/Douala",
    sourceCsv: ATTENDANCE_EXPORT_PREVIEW_HEADER, mappingCsv: ATTENDANCE_EXPORT_MAPPING_HEADER })
  fireEvent.change(screen.getByLabelText("Code du site"), { target: { value: "different-site" } })
  expect(screen.queryByText(/Correspondance salarié manquante/)).not.toBeInTheDocument()
})
