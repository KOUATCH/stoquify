"use client"

import { useRef, useState, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { commercialAgentsCopy } from "./commercial-agents-copy"

type Copy = typeof commercialAgentsCopy.en
type Feedback = "saving" | "saved" | "failed" | "invalid" | "stale" | "permissionDenied" | "uncertain"

export const formGridClass = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
export const controlClass = "dashboard-control min-h-10 w-full min-w-0 rounded-lg border px-3 text-sm"

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium text-[var(--dash-text)]">
      <span>{label}</span>
      {children}
    </label>
  )
}

export function DecimalField({
  label,
  value,
  change,
  required,
  readOnly,
  money = false,
}: {
  label: string
  value: string
  change: (value: string) => void
  required?: boolean
  readOnly?: boolean
  money?: boolean
}) {
  return (
    <Field label={label}>
      <Input
        inputMode="decimal"
        pattern={money ? "[0-9]{1,12}([.,][0-9]{1,2})?" : "[0-9]{1,9}([.,][0-9]{1,3})?"}
        className={`${controlClass} tabular-nums`}
        value={value}
        readOnly={readOnly}
        onChange={(event) => change(event.target.value)}
        required={required}
      />
    </Field>
  )
}

export function decimalInput(value: string) {
  return value.trim().replace(",", ".") || "0"
}

export function decimalUnits(value: string, places: 2 | 3): bigint {
  const [whole, fraction = "", excess] = decimalInput(value).split(".")
  if (excess !== undefined || !/^\d{1,12}$/.test(whole) || !/^\d{0,3}$/.test(fraction)) return BigInt(0)
  return BigInt(whole + fraction.slice(0, places).padEnd(places, "0"))
}

export function moneyText(cents: bigint, currency: string, locale: "en" | "fr") {
  const hundred = BigInt(100)
  const negative = cents < BigInt(0)
  const absolute = negative ? -cents : cents
  const whole = Intl.NumberFormat(locale).format(absolute / hundred)
  const fraction = (absolute % hundred).toString().padStart(2, "0")
  return `${negative ? "−" : ""}${whole}${locale === "fr" ? "," : "."}${fraction} ${currency}`
}

export function actionFeedback(result: { success: boolean; status?: number }) {
  if (result.success) return null
  if (result.status === 409) return "stale"
  if (result.status === 401 || result.status === 403) return "permissionDenied"
  if (result.status === 400 || result.status === 422) return "invalid"
  return "failed"
}

export function useRecordSubmission<Input>(
  save: (input: Input) => Promise<Exclude<Feedback, "saving" | "saved" | "uncertain"> | null>,
  onSaved: () => void,
) {
  const [feedback, setFeedback] = useState<Feedback>()
  const queued = useRef<Input | null>(null)
  const inFlight = useRef(false)

  async function submit(input: Input) {
    if (inFlight.current) return
    inFlight.current = true
    queued.current = input
    setFeedback("saving")

    let result: Awaited<ReturnType<typeof save>>
    try {
      result = await save(input)
    } catch {
      setFeedback("uncertain")
      return
    } finally {
      inFlight.current = false
    }

    queued.current = null
    setFeedback(result ?? "saved")
    if (result === null) onSaved()
  }

  return {
    feedback,
    clearFeedback: () => {
      if (!inFlight.current && queued.current === null) setFeedback(undefined)
    },
    locked: feedback === "saving" || feedback === "uncertain",
    submit,
    retry: () => {
      if (queued.current !== null) void submit(queued.current)
    },
  }
}

export function SaveControls({
  copy,
  label,
  saved,
  feedback,
  retry,
  disabled,
}: {
  copy: Copy
  label: string
  saved: string
  feedback?: Feedback
  retry: () => void
  disabled?: boolean
}) {
  const status = feedback === "saving" ? copy.savePending : feedback === "saved" ? saved : feedback ? copy[feedback] : null
  const error = feedback && feedback !== "saved" && feedback !== "saving"

  return (
    <div className="space-y-3">
      {status ? (
        <p className="text-sm text-[var(--dash-text)]" role={error ? "alert" : "status"}>
          {status}
        </p>
      ) : null}
      {feedback === "uncertain" ? (
        <Button type="button" variant="outline" className="dashboard-button-secondary h-auto min-h-10 whitespace-normal" onClick={retry}>
          {copy.retry}
        </Button>
      ) : (
        <Button type="submit" className="dashboard-button-primary h-auto min-h-10 whitespace-normal" disabled={disabled || feedback === "saving"}>
          {feedback === "saving" ? copy.savePending : label}
        </Button>
      )}
    </div>
  )
}
