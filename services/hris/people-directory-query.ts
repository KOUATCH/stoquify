import { z } from "zod"

export const directoryPageSizes: readonly number[] = [10, 25, 50]
export const defaultDirectoryPageSize = 25

export const peopleDirectoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).catch(1),
  pageSize: z.coerce.number().refine(size => directoryPageSizes.includes(size)).optional().catch(undefined),
  search: z.string().trim().max(120).catch(""),
  status: z.enum(["DRAFT", "ACTIVE", "SUSPENDED", "TERMINATED", "ARCHIVED"]).optional().catch(undefined),
  department: z.string().trim().max(120).catch(""),
})
export type PeopleDirectoryQuery = z.output<typeof peopleDirectoryQuerySchema>
export function peopleDirectoryHref(path: string, query: PeopleDirectoryQuery, page: number) {
  const params = new URLSearchParams()
  if (query.search) params.set("search", query.search)
  if (query.status) params.set("status", query.status)
  if (query.department) params.set("department", query.department)
  if (query.pageSize && query.pageSize !== defaultDirectoryPageSize) params.set("pageSize", String(query.pageSize))
  if (page > 1) params.set("page", String(page))
  return `${path}${params.size ? `?${params}` : ""}`
}
