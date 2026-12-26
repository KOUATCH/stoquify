"use client"

import { useRef, useState, type FormEvent } from "react"

import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

import { commercialAgentFinanceCopy } from "./commercial-agent-finance-copy"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { actionFeedback, controlClass, Field, useRecordSubmission } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentFinanceCopy
const hint = "text-sm text-[var(--dash-text-soft)]"

export function useAgentSubmission<Input>(save: (input: Input) => Promise<{ success: boolean; status?: number; code?: string | null }>, refresh: () => void) {
  const [identity, setIdentity] = useState<"required" | "verified">()
  const [authOpen, setAuthOpen] = useState(false)
  const recording = useRecordSubmission(async (input: Input) => {
    setIdentity(undefined)
    const result = await save(input)
    if (!result.success && result.code === "FRESH_AUTH_REQUIRED") {
      setIdentity("required")
      setAuthOpen(true)
    }
    return actionFeedback(result)
  }, refresh)
  return { ...recording, feedback: identity ? undefined : recording.feedback, identity, authOpen, setAuthOpen,
    needsAuth: identity === "required", verified: () => { setIdentity("verified"); setAuthOpen(false) } }
}

type IdentityState = Pick<ReturnType<typeof useAgentSubmission>, "identity" | "needsAuth" | "authOpen" | "setAuthOpen" | "verified">

export function AgentIdentity({ recording, locale, prompt }: { recording: IdentityState; locale: Locale; prompt?: string }) {
  const copy = commercialAgentFinanceCopy[locale]
  const common = commercialAgentsCopy[locale]
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const followUp = useRef<HTMLDivElement>(null)

  function changeOpen(next: boolean) {
    if (!pending) { setFailed(false); recording.setAuthOpen(next) }
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (pending) return
    const form = event.currentTarget
    const password = String(new FormData(form).get("password") ?? "")
    form.reset()
    setFailed(false)
    setPending(true)
    try {
      const result = await stepUpWithPasswordAction({ password })
      if (result.success) recording.verified()
      else setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      {recording.identity ? <div ref={followUp} tabIndex={-1} className="space-y-2 rounded focus-visible:outline focus-visible:outline-2">
        <p className={hint} role="status">{recording.needsAuth ? (prompt ?? copy.identityRequired) : copy.identityVerified}</p>
        {recording.needsAuth ? <Button type="button" onClick={() => changeOpen(true)} variant="outline" className="dashboard-button-secondary">{copy.verifyIdentity}</Button> : null}
      </div> : null}
      <Dialog open={recording.authOpen} onOpenChange={changeOpen}>
        <DialogContent className="dashboard-landing-theme dark bg-[var(--dash-surface)] text-[var(--dash-text)]" closeLabel={copy.close} closeDisabled={pending}
          onCloseAutoFocus={event => { event.preventDefault(); followUp.current?.focus() }}>
          <DialogHeader><DialogTitle>{copy.verifyIdentity}</DialogTitle><DialogDescription>{(prompt ?? copy.identityRequired)}</DialogDescription></DialogHeader>
          <form onSubmit={verify} className="space-y-3" aria-busy={pending}>
            <Field label={copy.password}>
              <Input className={controlClass} name="password" type="password" autoComplete="current-password" required disabled={pending} />
            </Field>
            {failed ? <p className={hint} role="alert">{copy.identityFailed}</p> : null}
            <Button type="submit" className="dashboard-button-primary" disabled={pending}>{pending ? common.savePending : copy.verifyIdentity}</Button>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
