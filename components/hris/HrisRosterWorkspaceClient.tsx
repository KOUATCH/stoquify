"use client"
import { useHrisFreshAuth } from "./useHrisFreshAuth"
import { HrisRosterWorkspace, type RosterWorkspace, type RosterExecute } from "./HrisRosterWorkspace"
import { readRosterAction, readOwnRosterAction, prepareRosterAction, approveRosterAction, previewAttendanceFileAction, commitAttendanceFileAction, resolveRosterAnomalyAction, certifyRosterAttendanceAction } from "@/actions/hris/roster.actions"
import { previewMappedAttendanceExportAction } from "@/actions/hris/attendance-export-preview.actions"
import { HrisAttendanceExportPreview } from "./HrisAttendanceExportPreview"
const commands={READ:readRosterAction,PREPARE:prepareRosterAction,APPROVE:approveRosterAction,PREVIEW:previewAttendanceFileAction,IMPORT:commitAttendanceFileAction,RESOLVE:resolveRosterAnomalyAction,CERTIFY:certifyRosterAttendanceAction}
export function HrisRosterWorkspaceClient({initial,locale,attendanceExportPreviewEnabled=false}:{initial:RosterWorkspace;locale:"en"|"fr";attendanceExportPreviewEnabled?:boolean}){
  const scope=String(initial.own)+initial.employees.map(e=>e.id).join(":")
  const recovery=useHrisFreshAuth(locale,scope)
  const execute:RosterExecute=(command,input)=>recovery.run(async()=>await (command==="READ"&&initial.own?readOwnRosterAction(input):commands[command](input)))
  return <>{recovery.dialog}<HrisRosterWorkspace key={scope} initial={initial} locale={locale} execute={execute}/>
    {attendanceExportPreviewEnabled&&!initial.own&&initial.canManage&&<HrisAttendanceExportPreview key={scope} locale={locale} request={input=>recovery.run(()=>previewMappedAttendanceExportAction(input))}/>}
  </>
}
