export type ModuleNavigationSnapshot = {
  visibleModules: string[]
  writableModules?: string[]
  newWorkModules?: string[]
  routes: Array<{ prefix: string; moduleSlug: string }>
}

export type ModuleNavigationItem = {
  href?: string
  moduleSlug?: string
  requiredModules?: readonly string[]
  accessIntent?: "read" | "write" | "new-work"
}

/** Presentation only. Every destination retains its own server authorization. */
export function moduleVisibleInNavigation(snapshot: ModuleNavigationSnapshot | undefined, item: ModuleNavigationItem): boolean {
  if (!snapshot) return true
  if (item.requiredModules?.some((slug) => !snapshot.visibleModules.includes(slug))) return false

  const path = (item.href ?? "").split(/[?#]/, 1)[0].replace(/^\/(en|fr)(?=\/)/, "")
  const explicit = item.moduleSlug && snapshot.routes.some((route) => route.moduleSlug === item.moduleSlug) ? item.moduleSlug : null
  const matched = snapshot.routes.filter(({ prefix }) => path === prefix || path.startsWith(`${prefix}/`)).sort((a, b) => b.prefix.length - a.prefix.length)[0]
  const moduleSlug = explicit ?? matched?.moduleSlug
  const accessIntent = item.accessIntent ?? "read"
  if (!moduleSlug) return accessIntent === "read"
  if (!snapshot.visibleModules.includes(moduleSlug)) return false
  if (accessIntent === "read") return true
  if (!snapshot.writableModules?.includes(moduleSlug)) return false
  return accessIntent === "write" || snapshot.newWorkModules?.includes(moduleSlug) === true
}
