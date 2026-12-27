"use client"

import { useId, useRef, useState, type FormEvent } from "react"

import { saveCommercialAgentAssignment, updateCommercialAgentActivity } from "@/actions/commercial-agents/commercial-agent.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { actionFeedback, controlClass, Field, formGridClass, SaveControls, useRecordSubmission } from "./commercial-agents-form-controls"

type Activity = { agentId: string; previousActivityId: string | null; isActive: boolean; reason: string }

type Props = {
  agent: CommercialAgentWorkspace["agents"][number]
  workspace: CommercialAgentWorkspace
  locale: keyof typeof commercialAgentsCopy
  refresh: () => void
}

type AssignmentInput = {
  agentId: string
  previousAssignmentId: string | null
  contact?: string
  supervisorId?: string
  sourceLocationId?: string
  locationId?: string
}

export function AgentAssignmentControl({ agent, workspace, locale, refresh }: Props) {
  const copy = commercialAgentsCopy[locale]
  const recording = useRecordSubmission(async (input: AssignmentInput) =>
    actionFeedback(await saveCommercialAgentAssignment(input)), refresh)
  if (!workspace.capabilities.updateAgent) return null
  const assignments = agent.assignments ?? []
  const active = assignments[0]
  const staff = workspace.supervisors ?? []
  const sites = workspace.locations
  const selectors = [
    { key: "sourceLocationId", label: copy.sourceAssignment, choices: sites.filter(site => site.canDispatch), empty: copy.anySite },
    { key: "locationId", label: copy.salesPointAssignment, choices: sites.filter(site => site.canSettle !== false), empty: copy.anySite },
    { key: "supervisorId", label: copy.supervisor, choices: staff, empty: copy.unassigned },
  ] as const

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const input: AssignmentInput = { agentId: agent.id, previousAssignmentId: active?.id ?? null }
    for (const key of ["contact", "sourceLocationId", "locationId", "supervisorId"] as const) {
      const value = String(data.get(key) ?? "").trim()
      if (value) input[key] = value
    }
    void recording.submit(input)
  }

  return (
    <details className="w-full min-w-0">
      <summary className="min-h-10 cursor-pointer break-words py-2 font-medium focus-visible:outline">{copy.assignment}</summary>
      <form className="space-y-3 pb-2" onSubmit={submit} onChange={recording.clearFeedback}>
        <p className="text-[var(--dash-text-soft)]">{copy.assignmentHelp}</p>
        <fieldset key={active?.id ?? "new"} disabled={recording.locked} className={`min-w-0 ${formGridClass}`}>
          <Field label={copy.contact}><Input className={controlClass} name="contact" defaultValue={active?.contact ?? ""} maxLength={180} /></Field>
          {selectors.map(({ key, label, choices, empty }) => (
            <Field key={key} label={label}>
              <select name={key} defaultValue={active?.[key] ?? ""} className={controlClass}>
                <option value="">{empty}</option>
                {active?.[key] && !choices.some(option => option.id === active[key])
                  ? <option value={active[key] ?? ""}>{copy.unavailable}</option> : null}
                {choices.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
              </select>
            </Field>
          ))}
        </fieldset>
        <SaveControls copy={copy} {...recording} label={copy.saveAssignment} saved={copy.assignmentSaved} />
      </form>
      <ol className="space-y-2 break-words text-[var(--dash-text-soft)]">
        {assignments.map(entry => (
          <li key={entry.id}>
            <p>{copy.effectiveAt} <time dateTime={entry.effectiveAt}>{entry.effectiveAt}</time> · {entry.contact || copy.noValue}</p>
            {selectors.map(({ key, label, choices, empty }) => (
              <p key={key}>{label} · {entry[key] ? choices.find(option => option.id === entry[key])?.name ?? entry[key] : empty}</p>
            ))}
          </li>
        ))}
      </ol>
    </details>
  )
}

export function AgentActivityControl({ agent, workspace, locale, refresh }: Props) {
  const copy = commercialAgentsCopy[locale]
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [request, setRequest] = useState<Activity>()
  const recording = useRecordSubmission(async (input: Activity) => actionFeedback(await updateCommercialAgentActivity(input)), () => {
    setRequest(undefined)
    refresh()
    requestAnimationFrame(() => trigger.current?.focus())
  })
  if (!workspace.capabilities.updateAgent) return null

  const latest = agent.lastActivity
  const stale = request && (request.previousActivityId !== (latest?.id ?? null) || request.isActive === agent.isActive)
  const label = agent.isActive ? copy.suspendAgent : copy.reactivateAgent

  function toggle() {
    recording.clearFeedback()
    setRequest(request ? undefined : { agentId: agent.id, previousActivityId: latest?.id ?? null, isActive: !agent.isActive, reason: "" })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (request?.reason.trim() && !stale && !recording.locked) void recording.submit({ ...request, reason: request.reason.trim() })
  }

  return (
    <div className="min-w-0 max-w-full space-y-2">
      <Button ref={trigger} type="button" disabled={recording.locked} onClick={toggle} variant="outline"
        aria-expanded={Boolean(request)} aria-controls={id} className="dashboard-button-secondary h-auto min-h-10 whitespace-normal">
        {request ? copy.cancelActivity : label}<span className="sr-only">{agent.name} · {agent.code}</span>
      </Button>
      {recording.feedback === "saved" ? <p role="status">{copy.activitySaved}</p> : null}
      <div id={id} hidden={!request}>
        {request ? (
          <form onSubmit={submit} onChange={recording.clearFeedback} className="max-w-lg space-y-3 break-words">
            <p className="text-[var(--dash-text-soft)]">{request.isActive ? copy.reactivationHelp : copy.suspensionHelp}</p>
            {latest ? <p>{copy.previousActivity} · {latest.createdAt} · {latest.actorId} · {latest.reason}</p> : null}
            <Field label={copy.activityReason}>
              <Textarea value={request.reason} onChange={event => setRequest({ ...request, reason: event.target.value })}
                required disabled={recording.locked || stale} maxLength={1000} className={controlClass} />
            </Field>
            {(stale || recording.feedback === "stale") && !recording.locked ? (
              <p role="alert">{copy.activityChanged}</p>
            ) : (
              <SaveControls copy={copy} label={request.isActive ? copy.confirmReactivation : copy.confirmSuspension}
                saved={copy.activitySaved} {...recording} disabled={!request.reason.trim()} />
            )}
          </form>
        ) : null}
      </div>
    </div>
  )
}
