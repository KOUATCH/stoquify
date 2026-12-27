"use client"

import { useState, useTransition } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { getCoreRowModel, useReactTable } from "@tanstack/react-table"
import { ArrowUpRight, ChevronDown, ListFilter, Users, X } from "lucide-react"

import { DataTablePagination } from "@/components/DataTableComponents/DataTablePagination"
import { DataTableSearch } from "@/components/DataTableComponents/DataTableSearch"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { localizePath } from "@/i18n/routing"
import {
  defaultDirectoryPageSize,
  directoryPageSizes,
  peopleDirectoryHref,
  type PeopleDirectoryQuery,
} from "@/services/hris/people-directory-query"
import type { HrisEmployeeDirectoryResult } from "@/services/hris/employee.service"
import type { Locale } from "@/types/bilingual"

const copy = {
  en: {
    title: "Employees", search: "Search employees or jobs", placeholder: "Search employees or jobs", clearSearch: "Clear search",
    applyShort: "Apply", clearShort: "Clear",
    department: "Department", status: "Status", all: "All statuses", apply: "Apply filters", clear: "Clear filters",
    employee: "Employee", job: "Job", mapping: "User mapping", readiness: "Readiness", ready: "Ready",
    blocker: "blocker", blockers: "blockers", none: "Not assigned", open: "Open profile", actions: "Actions",
    empty: "No employees match these filters.", noEmployees: "No employees in your current scope.",
    results: "matching employees", authorized: "authorized employees", pagination: "Employee pagination",
    table: "Employee directory, scroll horizontally for all columns",
    states: {
      DRAFT: "Draft", ACTIVE: "Active", SUSPENDED: "Suspended", TERMINATED: "Terminated", ARCHIVED: "Archived",
      LINKED: "Linked", UNMAPPED: "Unmapped", ORPHANED: "Mapping needs review",
    },
  },
  fr: {
    title: "Employés", search: "Rechercher un employé ou un poste", placeholder: "Nom ou poste", clearSearch: "Effacer la recherche",
    applyShort: "Appliquer", clearShort: "Effacer",
    department: "Service", status: "Statut", all: "Tous les statuts", apply: "Appliquer les filtres", clear: "Effacer les filtres",
    employee: "Employé", job: "Poste", mapping: "Compte utilisateur", readiness: "Préparation", ready: "Prêt",
    blocker: "point bloquant", blockers: "points bloquants", none: "Non affecté", open: "Ouvrir le profil", actions: "Actions",
    empty: "Aucun employé ne correspond à ces filtres.", noEmployees: "Aucun employé dans votre périmètre actuel.",
    results: "employés correspondants", authorized: "employés autorisés", pagination: "Pagination du personnel",
    table: "Annuaire du personnel, défilement horizontal pour toutes les colonnes",
    states: {
      DRAFT: "Brouillon", ACTIVE: "Actif", SUSPENDED: "Suspendu", TERMINATED: "Terminé", ARCHIVED: "Archivé",
      LINKED: "Lié", UNMAPPED: "Non lié", ORPHANED: "Lien à vérifier",
    },
  },
}

function DirectoryFilters({ locale, query, path }: { locale: Locale; query: PeopleDirectoryQuery; path: string }) {
  const c = copy[locale]
  const [search, setSearch] = useState(query.search)
  const clearHref = peopleDirectoryHref(path, { page: 1, pageSize: query.pageSize, search: "", department: "" }, 1)

  return (
    <form action={path} method="get" role="search" aria-label={c.title}
      className="dashboard-table-toolbar flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-[var(--dash-border-subtle)]">
      {query.pageSize && query.pageSize !== defaultDirectoryPageSize && (
        <input type="hidden" name="pageSize" value={query.pageSize} />
      )}
      <div className="min-w-0 basis-full lg:flex-1 lg:basis-60">
        <DataTableSearch name="search" maxLength={120} value={search} onChange={setSearch}
          placeholder={c.placeholder} ariaLabel={c.search} clearButtonLabel={c.clearSearch} />
      </div>
      <input name="department" aria-label={c.department} placeholder={c.department} defaultValue={query.department}
        maxLength={120} className="dashboard-control min-w-0 flex-1 basis-36 rounded-lg px-3 text-sm lg:max-w-44" />
      <div className="relative min-w-0 flex-1 basis-40 lg:max-w-44">
        <select name="status" aria-label={c.status} defaultValue={query.status ?? ""}
          className="dashboard-control w-full appearance-none rounded-lg pl-3 pr-8 text-sm">
          <option value="">{c.all}</option>
          {(["DRAFT", "ACTIVE", "SUSPENDED", "TERMINATED", "ARCHIVED"] as const).map(value => (
            <option key={value} value={value}>{c.states[value]}</option>
          ))}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" />
      </div>
      <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
        <Button type="submit" size="sm" aria-label={c.apply} className="dashboard-button-primary h-9 flex-1 rounded-lg sm:flex-none">
          <ListFilter aria-hidden="true" />
          <span className="sm:hidden">{c.applyShort}</span><span className="hidden sm:inline">{c.apply}</span>
        </Button>
        <Button asChild variant="outline" size="sm" className="dashboard-button-secondary h-9 flex-1 rounded-lg sm:flex-none">
          <a href={clearHref} aria-label={c.clear}>
            <X aria-hidden="true" />
            <span className="sm:hidden">{c.clearShort}</span><span className="hidden sm:inline">{c.clear}</span>
          </a>
        </Button>
      </div>
    </form>
  )
}

export function HrisEmployeeDirectoryTable({ employees, locale, pagination, query }: {
  employees: HrisEmployeeDirectoryResult["employees"]
  locale: Locale
  pagination: NonNullable<HrisEmployeeDirectoryResult["pagination"]>
  query: PeopleDirectoryQuery
}) {
  const c = copy[locale]
  const path = localizePath("/dashboard/people", locale)
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const current = { pageIndex: pagination.page - 1, pageSize: pagination.pageSize }
  const table = useReactTable({
    data: employees,
    columns: [],
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    pageCount: pagination.totalPages,
    state: { pagination: current },
    onPaginationChange: updater => {
      const next = typeof updater === "function" ? updater(current) : updater
      const page = next.pageSize === current.pageSize ? next.pageIndex + 1 : 1
      const href = peopleDirectoryHref(path, { ...query, pageSize: next.pageSize }, page)
      startTransition(() => router.push(href, { scroll: false }))
    },
  })

  return (
    <Card className="dashboard-glass-panel min-w-0 overflow-hidden rounded-lg text-[var(--dash-text)]" aria-busy={pending}>
      <CardHeader className="border-b border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.58)] px-5 py-4 sm:px-6">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--dash-spruce-soft)] text-[var(--dash-spruce)]">
            <Users className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">{c.title}</h2>
            <p role="status" className="text-sm text-[var(--dash-text-soft)]">
              {pagination.total} {c.results} · {pagination.authorizedTotal} {c.authorized}
            </p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="min-w-0 space-y-3 p-3 sm:p-5">
        <DirectoryFilters key={JSON.stringify(query)} locale={locale} query={query} path={path} />
        <div className="dashboard-data-table dashboard-table-shell">
          <Table scrollRegionLabel={c.table} containerClassName="focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-[var(--dash-brand)]">
            <caption className="sr-only">{c.title}</caption>
            <TableHeader>
              <TableRow>
                {[c.employee, c.status, c.job, c.department, c.mapping, c.readiness].map(label => (
                  <TableHead key={label} scope="col" className="px-3">{label}</TableHead>
                ))}
                <TableHead scope="col" className="px-3 text-right">{c.actions}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {employees.map(employee => {
                const blockers = employee.blockers.length
                return (
                  <TableRow key={employee.id}>
                    <TableCell className="p-3 font-medium"><span className="text-[var(--dash-text)]">{employee.displayName}</span></TableCell>
                    <TableCell className="p-3">
                      <Badge variant="outline" className={employee.status === "ACTIVE"
                        ? "border-transparent bg-[var(--dash-success-soft)] text-[var(--dash-success)]"
                        : "dashboard-filter-chip"}>
                        {c.states[employee.status]}
                      </Badge>
                    </TableCell>
                    <TableCell className="p-3">{employee.employment.jobTitle ?? c.none}</TableCell>
                    <TableCell className="p-3">{employee.employment.department ?? c.none}</TableCell>
                    <TableCell className="p-3">{c.states[employee.userMapping.state]}</TableCell>
                    <TableCell className="whitespace-nowrap p-3">
                      <span className={blockers ? "text-[var(--dash-warning)]" : "text-[var(--dash-success)]"}>
                        {blockers ? `${blockers} ${blockers === 1 ? c.blocker : c.blockers}` : c.ready}
                      </span>
                    </TableCell>
                    <TableCell className="p-3 text-right">
                      <Button asChild variant="outline" size="sm" className="dashboard-button-secondary rounded-lg">
                        <Link href={localizePath(`/dashboard/people/${employee.id}`, locale)} aria-label={`${c.open}: ${employee.displayName}`}>
                          {c.open}<ArrowUpRight aria-hidden="true" />
                        </Link>
                      </Button>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          {!employees.length && (
            <p className="px-4 py-8 text-center text-sm text-[var(--dash-text-soft)]">
              {pagination.authorizedTotal ? c.empty : c.noEmployees}
            </p>
          )}
        </div>
        <nav aria-label={c.pagination}>
          <fieldset disabled={pending} className="min-w-0">
            <DataTablePagination table={table} variant="landing" locale={locale}
              showSelectionCount={false} pageSizeOptions={directoryPageSizes} />
          </fieldset>
        </nav>
      </CardContent>
    </Card>
  )
}
