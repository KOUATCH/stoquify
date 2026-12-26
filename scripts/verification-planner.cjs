#!/usr/bin/env node

const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { repositoryFile, validate } = require("./verify-agent-workflow-contract.js")
const rules = require("./verification-planner-rules.json")

const usage = "Usage: node scripts/verification-planner.cjs [--summary] [--base <commit>] [--head <commit>] [-- <literal repository paths>]"
const domainRoots = ["actions/pos", "services/pos", "components/pos", "actions/payroll", "services/payroll", "components/payroll", "components/hr-payroll"]
const evidenceRoots = [...domainRoots, "tests/e2e", "tests/postgres", "tests/s04-s05", "scripts/fixtures"]
const gitEnvironment = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }
for (const variable of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_SHALLOW_FILE", "GIT_PREFIX"]) {
  delete gitEnvironment[variable]
}

function readOptions(args) {
  const options = { base: "HEAD", paths: [] }
  const supplied = new Set()
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === "--") {
      options.paths = args.slice(index + 1).map(value => {
        const relative = value.replace(/\/$/, "")
        if (relative.includes("\\") || /^[A-Za-z]:/.test(relative) ||
            relative.split("/").some(part => !part || part === "." || part === "..")) {
          throw new Error(`Expected a repository-relative path: ${value}`)
        }
        return relative
      })
      if (!options.paths.length) throw new Error("Supply at least one path after --")
      break
    }
    if (flag === "--summary" && !options.summary) {
      options.summary = true
      continue
    }
    const value = args[++index]
    if (!["--base", "--head"].includes(flag) || supplied.has(flag) || !value || value.startsWith("-")) {
      throw new Error(usage)
    }
    supplied.add(flag)
    options[flag.slice(2)] = value
  }
  return options
}

function git(root, args) {
  const result = spawnSync("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env: gitEnvironment,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || `Git failed: ${args[0]}`)
  return result.stdout
}

function nulFields(value) {
  return value ? value.slice(0, -1).split("\0") : []
}

function readChanges(root, base, checkedOutHead, target, scope) {
  const differences = nulFields(git(root, ["diff", "--name-status", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base,
    ...(target ? [target] : []), "--", ...scope]))
  const changes = []
  for (let index = 0; index < differences.length; index += 2) {
    changes.push({ status: differences[index], path: differences[index + 1] })
  }
  if (!target) {
    // A staged deletion followed by an untracked recreation can show up in both lists.
    // Both statuses matter for review. A path is still matched to each rule only once.
    const untracked = nulFields(git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...scope]))
    for (const file of untracked) changes.push({ status: "?", path: file })
  }
  return { base, head: target || checkedOutHead, comparison: target ? "commits" : "working-tree", scope, changes }
}

function matches(rule, file) {
  return (!rule.extensions || rule.extensions.includes(path.posix.extname(file))) && rule.paths.some(pattern =>
    pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern)
}

function evidenceStem(file) {
  return path.posix.basename(file).split(".")[0]
    .replace(/([a-z\d])([A-Z])/g, "$1-$2").toLowerCase()
    .replace(/-(?:fixtures?|setup)$/, "")
}

function evidenceKind(file) {
  if (/(?:^|\/)(?:__fixtures__|fixtures)\/|(?:[.-](?:fixture|setup))\.[cm]?[jt]sx?$/.test(file)) return "fixture"
  if (/\.postgres\.(?:test|spec)\./.test(file)) return "postgres"
  if (/^tests\/e2e\/.*\.spec\./.test(file)) return "browser"
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) return "mocked-unit"
  return null
}

function evidenceInventory(root, target, paths) {
  const domain = paths.some(file => domainRoots.some(dir => file.startsWith(`${dir}/`)) ||
    /^app\/\[locale\]\/\(dashboard\)\/dashboard\/(?:pos|payroll)\//.test(file))
  if (!domain) return []
  const files = target
    ? nulFields(git(root, ["ls-tree", "-r", "--name-only", "-z", target, "--", ...evidenceRoots]))
    : nulFields(git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...evidenceRoots]))
  return [...new Set(files)].flatMap(file => {
    const kind = evidenceKind(file)
    return kind ? [{ path: file, kind, stem: evidenceStem(file) }] : []
  })
}

function relatedEvidence(inventory, paths, kind) {
  const names = paths.map(evidenceStem).filter(name => !/^(?:index|page|layout|types|schemas?|utils?|config)$/.test(name))
  return inventory.flatMap(file => {
    if (file.kind !== kind) return []
    if (paths.includes(file.path)) return [{ ...file, score: 3, basis: "changed-test" }]
    if (names.includes(file.stem)) return [{ ...file, score: 2, basis: "matching-name" }]
    if (names.some(name => name.includes("-") && (file.stem.startsWith(`${name}-`) || file.stem.endsWith(`-${name}`)))) {
      return [{ ...file, score: 1, basis: "related-name" }]
    }
    return []
  }).sort((left, right) => right.score - left.score || (left.path < right.path ? -1 : 1)).slice(0, 3)
}

function evidenceSuggestions(curated, discovered) {
  const named = (curated || []).map(path => ({ path, basis: "rule" }))
  return [...named, ...discovered.filter(file => !named.some(entry => entry.path === file.path))
    .map(({ path, basis }) => ({ path, basis }))]
}

function candidateInventory(root, target, candidates) {
  if (target && candidates.length) {
    const entries = nulFields(git(root, ["ls-tree", "-r", "--full-tree", "-z", target, "--", ...candidates]))
    return new Set(entries.filter(entry => /^100(?:644|755) blob /.test(entry))
      .map(entry => entry.slice(entry.indexOf("\t") + 1)))
  }
  return new Set(candidates.filter(file => {
    try {
      return Boolean(repositoryFile(root, file))
    } catch {
      return false
    }
  }))
}

function describeCommand(name, registry, verified, historical) {
  if (historical) return { name, status: "review-required", reason: "Registry classification applies to the current checkout only." }
  if (!verified.ok) return { name, status: "review-required", reason: "Workflow contract validation failed." }
  if (!Object.hasOwn(registry, name)) return { name, status: "unclassified", reason: "Review the exact command before using it." }
  const entry = registry[name]
  return { name, status: entry.auditAllowed ? "registry-eligible" : "prohibited-in-audit", reason: entry.reason }
}

function plan(root, options) {
  const checkedOutHead = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim()
  const resolveCommit = value => git(root, ["rev-parse", "--verify", "--end-of-options", `${value}^{commit}`]).trim()
  const target = options.head ? resolveCommit(options.head) : null
  const source = readChanges(root, options.base === "HEAD" ? checkedOutHead : resolveCommit(options.base), checkedOutHead, target, options.paths)
  const paths = [...new Set(source.changes.map(change => change.path))]
  const selected = rules.map(rule => ({ rule, paths: paths.filter(file => matches(rule, file)) }))
    .filter(selection => selection.paths.length)
  const matched = new Set(selected.flatMap(selection => selection.paths))
  const unmappedPaths = paths.filter(file => !matched.has(file))
  const inventory = evidenceInventory(root, target, paths)
  const routed = selected.flatMap(({ rule, paths: matchedPaths }) => rule.obligations.map(item => ({
    item, matchedPaths,
    candidates: evidenceSuggestions(item.candidates, relatedEvidence(inventory, matchedPaths, item.kind)),
    fixtures: evidenceSuggestions(item.fixtures, ["postgres", "browser", "integration"].includes(item.kind)
      ? relatedEvidence(inventory, matchedPaths, "fixture") : []),
  })))
  const candidateFiles = [...new Set(routed.flatMap(({ candidates, fixtures }) =>
    [...candidates, ...fixtures].map(file => file.path)))]
  const existing = candidateInventory(root, target, candidateFiles)
  const verified = validate(root)
  const registry = verified.ok ? JSON.parse(fs.readFileSync(repositoryFile(root, "docs/ecc/command-registry.json"), "utf8")).commands : {}
  const status = files => files.flatMap(file => {
    if (existing.has(file.path)) return [{ ...file, status: "present" }]
    return file.basis === "rule" ? [{ ...file, status: "missing" }] : []
  })
  const obligations = routed.map(({ item, matchedPaths, candidates, fixtures }) => ({
    id: item.id,
    kind: item.kind,
    review: item.review,
    ...(item.when ? { when: item.when } : {}),
    matchedPaths,
    evidence: "not-run",
    candidates: status(candidates),
    fixtures: status(fixtures),
    commands: (item.commands || []).map(name => describeCommand(name, registry, verified, Boolean(target))),
  }))
  const widen = selected.filter(({ rule }) => rule.widen).map(({ rule }) => rule.id)
  if (unmappedPaths.length) {
    obligations.push({
      id: "unmapped-scope-review",
      kind: "manual",
      review: "Trace callers and affected tenant, financial, database, and UI controls. Choose evidence lanes with the relevant owner before using a narrow plan.",
      matchedPaths: unmappedPaths,
      evidence: "not-run",
      candidates: [],
      fixtures: [],
      commands: [],
    })
  }
  const missingCandidate = obligations.some(item => [...item.candidates, ...item.fixtures].some(file => file.status === "missing"))
  return {
    source,
    advisory: true,
    registry: { ok: verified.ok, errors: verified.errors, scope: "current-checkout" },
    needsScopeReview: Boolean(widen.length || unmappedPaths.length || missingCandidate || !verified.ok),
    widen,
    unmappedPaths,
    obligations,
  }
}

function formatSummary(result) {
  const { source, registry, needsScopeReview, widen, obligations } = result
  const lines = [
    `Advisory plan (${source.comparison}) ${source.base} -> ${source.head}`,
    "Checks are unrun. Verify candidate coverage, runner, setup and target.",
    ...source.changes.map(change => `${change.status} ${change.path}`),
  ]
  if (needsScopeReview) lines.push(`Scope review required${widen.length ? `: ${widen.join(", ")}` : ""}`)
  for (const file of result.unmappedPaths) lines.push(`Unmapped: ${file}`)
  for (const error of registry.errors) lines.push(`Registry: ${error}`)
  for (const item of obligations) {
    lines.push(`- ${item.kind} [${item.id}]${item.when ? ` if ${item.when}` : ""}: ${item.review}`)
    for (const file of item.candidates) lines.push(`  Candidate (${file.basis}, ${file.status}): ${file.path}`)
    for (const file of item.fixtures) lines.push(`  Fixture setup (${file.basis}, ${file.status}): ${file.path}`)
    for (const command of item.commands) lines.push(`  Command ${command.name} (${command.status}): ${command.reason}`)
  }
  return lines.join("\n")
}

function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage)
    return 0
  }
  try {
    const options = readOptions(args)
    const result = plan(path.resolve(__dirname, ".."), options)
    console.log(options.summary ? formatSummary(result) : JSON.stringify(result, null, 2))
    return result.registry.ok ? 0 : 1
  } catch (error) {
    console.error(error.message)
    return 1
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2))
module.exports = { plan, readOptions, gitEnvironment }
