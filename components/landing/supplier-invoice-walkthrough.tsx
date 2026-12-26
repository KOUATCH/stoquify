"use client"

import { useId, useState } from "react"
import { ArrowUpRight, ClipboardCheck, PackageCheck, ShieldCheck } from "lucide-react"
import { useLocale } from "next-intl"
import { Link } from "@/i18n/navigation"
import "./supplier-invoice-walkthrough.css"

const orderReference = "PO-014"
const receiptReference = "GR-014"
const invoiceReference = "INV-014"
const quantity = 24
const amount = 72000
const amountEn = `${new Intl.NumberFormat("en").format(amount)} XAF`
const amountFr = `${new Intl.NumberFormat("fr").format(amount)} XAF`
const stepIcons = [PackageCheck, ClipboardCheck, ShieldCheck]

const walkthroughCopy = {
  en: {
    heading: "From goods receipt to supplier payable",
    summary: "Record what arrived, match the invoice against the order and receipt, then give a second reviewer the evidence to approve it.",
    stepsLabel: "Walkthrough steps",
    sampleLabel: "Sample workflow · Fictional data",
    link: "Explore supplier payables",
    steps: [
      {
        label: "Receive the goods",
        heading: "Record the delivery against the order",
        description: `The receiving team records ${quantity} units against the purchase order. The goods receipt becomes a reference for invoice preparation.`,
        status: "Receipt recorded",
        records: [
          ["Purchase order", orderReference],
          ["Goods receipt", receiptReference],
          ["Quantity received", `${quantity} units`],
        ],
      },
      {
        label: "Match the invoice",
        heading: "Compare the three records",
        description: `The preparer compares the supplier invoice with the order and receipt, then sends the matched ${amountEn} invoice for approval.`,
        status: "Matched · Awaiting approval",
        records: [
          ["Purchase order", orderReference],
          ["Goods receipt", receiptReference],
          ["Supplier invoice", invoiceReference],
        ],
      },
      {
        label: "Review and approve",
        heading: "A second reviewer approves the invoice",
        description: "A reviewer other than the preparer checks the linked records and approves the invoice. One supplier payable is recorded.",
        status: "Payable recorded",
        records: [
          ["Approved invoice", invoiceReference],
          ["Payables recorded", "1"],
          ["Amount due", amountEn],
        ],
      },
    ],
  },
  fr: {
    heading: "De la réception à la dette fournisseur",
    summary: "Enregistrez la livraison, rapprochez la facture de la commande et de la réception, puis transmettez les justificatifs à une autre personne pour validation.",
    stepsLabel: "Étapes du parcours",
    sampleLabel: "Parcours de démonstration · Données fictives",
    link: "Explorer les dettes fournisseurs",
    steps: [
      {
        label: "Réceptionner les articles",
        heading: "Enregistrer la livraison sur la commande",
        description: `L’équipe de réception enregistre ${quantity} unités sur la commande fournisseur. Le bon de réception sert ensuite à préparer la facture.`,
        status: "Réception enregistrée",
        records: [
          ["Commande fournisseur", orderReference],
          ["Bon de réception", receiptReference],
          ["Quantité reçue", `${quantity} unités`],
        ],
      },
      {
        label: "Rapprocher la facture",
        heading: "Comparer les trois pièces",
        description: `La personne chargée de la préparation rapproche la facture de la commande et de la réception, puis soumet la facture de ${amountFr} pour validation.`,
        status: "Rapprochée · En attente de validation",
        records: [
          ["Commande fournisseur", orderReference],
          ["Bon de réception", receiptReference],
          ["Facture fournisseur", invoiceReference],
        ],
      },
      {
        label: "Vérifier et valider",
        heading: "Une autre personne valide la facture",
        description: "Une personne distincte de celle qui a préparé la facture vérifie les pièces liées, puis la valide. Une seule dette fournisseur est enregistrée.",
        status: "Dette fournisseur enregistrée",
        records: [
          ["Facture validée", invoiceReference],
          ["Dettes enregistrées", "1"],
          ["Montant dû", amountFr],
        ],
      },
    ],
  },
}

export function SupplierInvoiceWalkthrough() {
  const copy = walkthroughCopy[useLocale() === "fr" ? "fr" : "en"]
  const id = useId()
  const [active, setActive] = useState(0)
  const step = copy.steps[active]
  const StepIcon = stepIcons[active]

  return (
    <section
      className="supplier-walkthrough"
      id="supplier-invoice-walkthrough"
      aria-labelledby={`${id}-heading`}
      data-visual-classification="sample"
    >
      <div className="supplier-walkthrough-intro">
        <p className="supplier-walkthrough-sample">{copy.sampleLabel}</p>
        <h3 id={`${id}-heading`}>{copy.heading}</h3>
        <p>{copy.summary}</p>
        <fieldset className="supplier-walkthrough-steps">
          <legend>{copy.stepsLabel}</legend>
          <div className="supplier-walkthrough-options">
            {copy.steps.map((item, index) => (
              <label className="supplier-walkthrough-option" key={item.label}>
                <input
                  type="radio"
                  name={id}
                  checked={active === index}
                  onChange={() => setActive(index)}
                  aria-controls={`${id}-detail`}
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <Link className="supplier-walkthrough-link" href="/products/payables">
          {copy.link} <ArrowUpRight size={16} aria-hidden="true" />
        </Link>
      </div>
      <div className="supplier-walkthrough-record" id={`${id}-detail`} aria-live="polite" aria-atomic="true">
        <div className="supplier-walkthrough-status">
          <StepIcon size={17} aria-hidden="true" />
          {step.status}
        </div>
        <h4>{step.heading}</h4>
        <p>{step.description}</p>
        <dl>
          {step.records.map(([term, value]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  )
}
