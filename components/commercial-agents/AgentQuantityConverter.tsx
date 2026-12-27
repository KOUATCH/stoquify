"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { controlClass, Field } from "./commercial-agents-form-controls"
import { decimalText } from "./commercial-agent-settlement-draft"

// Up to six rate decimals and three stock decimals give nine base-unit
// decimals. Scale both inputs identically before checking exact divisibility.
function scaled(text: string) {
  const value = text.trim().replace(",", ".")
  if (!/^\d{1,21}(\.\d{1,9})?$/.test(value)) return BigInt(0)
  const [whole, fraction = ""] = value.split(".")
  return BigInt(whole + fraction.padEnd(9, "0"))
}

export function stockQuantity(baseQuantity: string, conversionRate: string) {
  const rate = scaled(conversionRate)
  const numerator = scaled(baseQuantity) * BigInt(1000)
  if (!rate || !numerator || numerator % rate !== BigInt(0)) return null
  const thousandths = numerator / rate
  return thousandths <= BigInt("999999999999") ? decimalText(thousandths, 3) : null
}

type Target = { id: string; label: string; apply: (quantity: string) => void }

export function AgentQuantityConverter({ unit, locale, targets }: {
  unit: { unitLabel: string; baseUnit?: string | null; conversionRate?: string | null }
  locale: "en" | "fr"
  targets: Target[]
}) {
  const [amount, setAmount] = useState("")
  const [selection, setSelection] = useState("")
  const { unitLabel, baseUnit, conversionRate } = unit
  if (!unitLabel || !baseUnit || !conversionRate || !scaled(conversionRate)) return null
  const target = targets.length === 1 ? targets[0] : targets.find(option => option.id === selection)
  const result = stockQuantity(amount, conversionRate)
  const fr = locale === "fr"
  return (
    <details className="min-w-0 space-y-2 break-words text-sm">
      <summary className="min-h-10 cursor-pointer py-2 font-medium focus-visible:outline">
        {fr ? "Convertir depuis" : "Convert from"} {baseUnit}
      </summary>
      <p className="text-[var(--dash-text-soft)]">1 {unitLabel} = {conversionRate} {baseUnit}</p>
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <Field label={`${fr ? "Quantité de base" : "Base quantity"} (${baseUnit})`}>
          <Input className={controlClass} inputMode="decimal" maxLength={31} value={amount}
            onChange={event => setAmount(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault() }} />
        </Field>
        {targets.length > 1 && (
          <Field label={fr ? "Quantité à renseigner" : "Quantity to fill"}>
            <select className={controlClass} value={selection} onChange={event => setSelection(event.target.value)}>
              <option value="">{fr ? "Choisir la destination" : "Choose outcome"}</option>
              {targets.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </Field>
        )}
        <Button type="button" className="dashboard-button-secondary h-auto min-h-10 whitespace-normal" variant="outline"
          disabled={!target || !result} onClick={() => {
            if (!target || !result) return
            target.apply(result)
            setAmount("")
            setSelection("")
          }}>
          {fr ? "Appliquer la quantité" : "Apply quantity"}
        </Button>
      </div>
      <p aria-live="polite" className="font-medium tabular-nums">
        {result ? `${fr ? result.replace(".", ",") : result} ${unitLabel}` : amount && (fr
          ? "Saisissez une quantité positive donnant un résultat exact de trois décimales au maximum."
          : "Enter a positive quantity that converts exactly within three stock decimals.")}
      </p>
    </details>
  )
}
