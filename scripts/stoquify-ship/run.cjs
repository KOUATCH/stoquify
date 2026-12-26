const { createHash } = require("node:crypto")
const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { spawnSync } = require("node:child_process")
const { classifyFiles, decide } = require("./policy.cjs")
const { applyPatch } = require("./patch.cjs")
const { githubClient, currentCi, currentFeedback, shaPattern } = require("./github.cjs")
const { redact, readResult, reviewChange } = require("./model.cjs")

const MARKER = "<!-- stoquify-ship:v1:"
const MAX_DIFF = 48_000
const MAX_FILES = 30
const MAX_PER_RUN = 5
const RETRY_DELAY_MS = 15 * 60 * 1000

function settings(env) {
  const mode = env.SHIP_MODE
  if (!["observe", "repair", "merge"].includes(mode)) throw new Error("Unknown Stoquify Ship mode")
  const bot = env.SHIP_BOT_LOGIN || (mode === "observe" ? "github-actions[bot]" : "")
  if (!/^[a-z\d-]+\[bot\]$/.test(bot)) throw new Error("Set the exact Stoquify Ship App bot login")
  if (env.SHIP_APP_SLUG && bot !== `${env.SHIP_APP_SLUG}[bot]`) throw new Error("Configured bot does not match the GitHub App")
  const pilotValue = (env.SHIP_PILOT_PR || "").trim()
  const pilot = pilotValue ? numbered(pilotValue) : null
  if (pilotValue && !pilot) throw new Error("SHIP_PILOT_PR must be a positive pull request number")
  return { mode, bot, pilot, repo: env.GITHUB_REPOSITORY,
    authors: new Set((env.SHIP_AUTHORS || "").split(/[\s,]+/).filter(Boolean).map(login => login.toLowerCase())) }
}

function numbered(value) {
  const n = Number(value)
  return /^\d+$/.test(String(value)) && Number.isSafeInteger(n) && n > 0 ? n : null
}

async function targets(api, eventName, event, manual) {
  if (eventName === "workflow_dispatch") {
    const n = numbered(manual)
    if (!n) throw new Error("A positive pull request number is required")
    return [n]
  }
  if (eventName === "pull_request_target") return [numbered(event.pull_request?.number)].filter(Boolean)
  if (eventName === "issue_comment") return event.issue?.pull_request && event.comment?.user?.type === "User" &&
    ["OWNER", "MEMBER", "COLLABORATOR"].includes(event.comment.author_association) ?
    [numbered(event.issue.number)].filter(Boolean) : []
  if (eventName === "workflow_run" && event.workflow_run?.event === "pull_request") {
    return [...new Set((event.workflow_run.pull_requests ?? []).map(pr => numbered(pr.number)).filter(Boolean))]
  }
  if (eventName === "schedule") {
    const result = await api.request("/pulls?state=open&sort=updated&direction=desc&per_page=25")
    return result.map(pr => numbered(pr.number)).filter(Boolean)
  }
  return []
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function savedState(comments, bot) {
  for (const comment of comments.toReversed()) {
    if (comment.user?.login !== bot || comment.user.type !== "Bot" || !Number.isSafeInteger(comment.id)) continue
    const match = comment.body?.match(/<!-- stoquify-ship:v1:([A-Za-z0-9_-]+) -->/)
    if (!match) continue
    try {
      const state = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"))
      if (Number.isInteger(state.attempts) && state.attempts >= 0 && state.attempts <= 2) return { ...state, commentId: comment.id }
    } catch {
      return { attempts: 2, invalid: true }
    }
    return { attempts: 2, invalid: true }
  }
  return { attempts: 0 }
}

function modelFiles(files) {
  let bytes = 0
  if (files.length === 0 || files.length > MAX_FILES) return null
  const result = []
  for (const file of files) {
    if (typeof file.patch !== "string" || /(?:^|\/)(?:\.env(?:\.|$)|[^/]+\.(?:pem|key|pfx|p12)$)/i.test(file.filename)) return null
    let additions = 0
    let deletions = 0
    let inHunk = false
    for (const line of file.patch.split("\n")) {
      if (line.startsWith("@@ ")) inHunk = true
      else if (inHunk && line.startsWith("+")) additions++
      else if (inHunk && line.startsWith("-")) deletions++
    }
    if (!inHunk || additions !== file.additions || deletions !== file.deletions) return null
    const patch = redact(file.patch)
    if (patch !== file.patch) return null
    bytes += Buffer.byteLength(patch)
    if (bytes > MAX_DIFF) return null
    result.push({ filename: file.filename, status: file.status, previous_filename: file.previous_filename, patch })
  }
  return result
}

async function snapshot(api, number, config, defaultBranch) {
  const remote = await api.request(`/pulls/${number}`)
  if (remote.state !== "open" || remote.draft || remote.base?.ref !== defaultBranch ||
      remote.base?.repo?.full_name !== config.repo || remote.head?.repo?.full_name !== config.repo ||
      remote.head.ref === defaultBranch || remote.user?.type !== "User" ||
      !shaPattern.test(remote.head.sha) || !shaPattern.test(remote.base.sha)) return null
  const pr = { head: remote.head.sha, base: remote.base.sha, state: remote.state, draft: remote.draft,
    sameRepo: true, mergeable: remote.mergeable, mergeableState: remote.mergeable_state,
    authorAllowed: config.authors.has(remote.user.login.toLowerCase()) }
  const files = remote.changed_files <= MAX_FILES ? await api.list(`/pulls/${number}/files`, undefined, 1) : []
  const scopedFiles = files.length === remote.changed_files ? files : []
  const classification = classifyFiles(scopedFiles)
  const [ci, feedback, comments] = await Promise.all([
    currentCi(api, remote, config.repo), currentFeedback(api, remote), api.list(`/issues/${number}/comments`),
  ])
  const state = savedState(comments, config.bot)
  const feedbackKey = digest(feedback)
  const diffKey = digest(scopedFiles.map(file => [file.filename, file.status, file.previous_filename, file.additions, file.deletions, file.patch]))
  // A first CI failure deserves one new review with its diagnostic context.
  const reviewKey = digest([pr.head, pr.base, diffKey, feedbackKey, ci.state === "fail" ? [ci.runId, ci.attempt] : null])
  const evidenceKey = digest([reviewKey, ci, pr.mergeable, pr.mergeableState, config.mode, pr.authorAllowed])
  const reviewFiles = modelFiles(scopedFiles)
  const canRepair = reviewFiles !== null && config.mode !== "observe" && classification.remediation && pr.authorAllowed && state.attempts < 2
  const modelCi = { ...ci, jobs: ci.jobs?.map(job => ({ ...job,
    failedSteps: job.failedSteps.map(redact),
    annotations: job.annotations?.map(item => ({ ...item, message: redact(item.message) })),
  })) }
  const input = { files: reviewFiles, canRepair, ci: modelCi, feedback: {
    ...feedback, items: feedback.items.map(item => ({ ...item, body: redact(item.body || "") })),
  } }
  return { remote, pr, files: scopedFiles, state, ci, feedback, input, reviewKey, evidenceKey, classification }
}

function alreadyReconciled(snap, now = Date.now()) {
  return snap.state.evidenceKey === snap.evidenceKey &&
    !(Number.isSafeInteger(snap.state.pendingUntil) && snap.state.pendingUntil <= now)
}

function planEntry(snap) {
  if (snap.state.invalid || alreadyReconciled(snap)) return null
  const recovering = snap.state.evidenceKey === snap.evidenceKey
  const cached = !recovering && snap.state.reviewKey === snap.reviewKey && snap.state.review
  const result = cached ? { ...snap.state.review, patch: "" } : (snap.input.files ? null : { verdict: "blocked", findings: [], patch: "" })
  return { number: snap.remote.number, head: snap.pr.head, base: snap.pr.base, reviewKey: snap.reviewKey,
    evidenceKey: snap.evidenceKey, input: snap.input, result }
}

async function addFailureContext(api, entry) {
  if (entry.result || !entry.input.canRepair || entry.input.ci.state !== "fail") return
  const failed = entry.input.ci.jobs.find(job => job.outcome === "failure" && Number.isSafeInteger(job.jobId))
  if (!failed) return
  try {
    const log = await api.jobLog(failed.jobId)
    const names = entry.input.files.map(file => file.filename)
    const lines = log.split(/\r?\n/).filter(line => names.some(name => line.includes(name)) || /\b(?:error|TS\d{4}|FAIL)\b/i.test(line))
    failed.excerpt = redact(lines.slice(-20).map(line => line.slice(0, 400)).join("\n"))
  } catch {
    // Expired or unavailable logs still leave job and annotation evidence.
  }
}

async function plan(api, config, env) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
  const repo = await api.request("")
  const candidates = env.GITHUB_EVENT_NAME === "schedule" && config.pilot ? [config.pilot] :
    await targets(api, env.GITHUB_EVENT_NAME, event, env.SHIP_MANUAL_PR)
  const result = []
  for (const number of candidates) {
    if (config.pilot && number !== config.pilot) continue
    try {
      const snap = await snapshot(api, number, config, repo.default_branch)
      const entry = snap && planEntry(snap)
      if (entry) {
        await addFailureContext(api, entry)
        result.push(entry)
      }
    } catch (error) {
      if (env.GITHUB_EVENT_NAME !== "schedule") throw error
      console.error(`Stoquify Ship could not collect evidence for PR #${number}: ${error.message}`)
    }
    if (result.length === MAX_PER_RUN) break
  }
  return result
}

function escaped(message) {
  return redact(String(message ?? "")).replace(/[\r\n]+/g, " ").replace(/[@`<>]/g, " ").slice(0, 700)
}

async function report(api, snap, decision, review, attempts, note, lifecycle = {}) {
  const { pr, ci, state } = snap
  const marker = { attempts, reviewKey: snap.reviewKey, evidenceKey: snap.evidenceKey, ...lifecycle,
    review: { verdict: review.verdict, findings: review.findings } }
  const jobLines = ci.jobs?.map(job => `- ${escaped(job.name)}: **${escaped(job.outcome)}**`) ?? []
  const lines = [`${MARKER}${Buffer.from(JSON.stringify(marker)).toString("base64url")} -->`, "## Stoquify Ship",
    `Decision **${decision.action}**. ${escaped(decision.reason)}`,
    note ? escaped(note) : "", "", `Base \`${pr.base}\` · Head \`${pr.head}\` · Repair/update attempts ${attempts}/2`,
    `Review **${review.verdict}** · Existing CI **${ci.state}**${ci.runId ? ` (run \`${ci.runId}\`, attempt \`${ci.attempt}\`)` : ""}`,
    ...jobLines, "", ...review.findings.map(f => `- \`${escaped(f.path)}${f.line ? `:${f.line}` : ""}\` ${escaped(f.summary)}`),
    "", "CI results are shown by job. Database and browser evidence require their respective suite outputs."]
  const path = state.commentId ? `/issues/comments/${state.commentId}` : `/issues/${snap.remote.number}/comments`
  const comment = await api.request(path, { method: state.commentId ? "PATCH" : "POST", body: { body: lines.join("\n") } })
  if (Number.isSafeInteger(comment?.id)) snap.state.commentId = comment.id
}

async function strictProtection(api, branch) {
  try {
    const protection = await api.request(`/branches/${encodeURIComponent(branch)}/protection`)
    const status = protection.required_status_checks
    const checks = [...(status?.contexts ?? []), ...(status?.checks ?? []).map(check => check.context)]
    return protection.enforce_admins?.enabled === true && status?.strict === true && checks.length > 0
  } catch (error) {
    if (/HTTP (403|404)\b/.test(error.message)) return false
    throw error
  }
}

function git(cwd, args, token) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null"
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nullDevice,
    GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" })
  delete env.SHIP_TOKEN
  if (token) {
    env.GIT_CONFIG_COUNT = "1"
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader"
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
  }
  const result = spawnSync("git", ["-c", `core.hooksPath=${nullDevice}`, "-c", "core.autocrlf=false", "-c", "core.fsmonitor=false",
    "-c", "http.followRedirects=false", "-C", cwd, ...args], {
    env, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`Git ${args[0]} failed`)
  return result.stdout
}

function regularFiles(cwd, head, files) {
  const paths = files.map(file => file.filename)
  const records = git(cwd, ["ls-tree", "-rz", head, "--", ...paths]).split("\0").filter(Boolean)
  const safe = new Set(records.filter(record => /^100644 blob [0-9a-f]{40}\t/.test(record)).map(record => record.split("\t")[1]))
  return paths.every(path => safe.has(path))
}

async function remoteGit(_cwd, snap, config, token, patch, beforePush) {
  const { pr, remote, files } = snap
  const url = `https://github.com/${config.repo}.git`
  const temp = mkdtempSync(join(tmpdir(), "stoquify-ship-"))
  try {
    git(temp, ["init", "--quiet", "--template="])
    git(temp, ["remote", "add", "origin", url])
    git(temp, ["fetch", "--no-tags", "--depth=1", "--filter=blob:none", "origin", pr.head], token)
    if (!regularFiles(temp, pr.head, files)) throw new Error("PR contains nonregular or executable files")
    if (!patch) return
    const ref = `refs/heads/${remote.head.ref}`
    git(temp, ["check-ref-format", ref])
    git(temp, ["sparse-checkout", "set", "--no-cone", ...files.map(file => `/${file.filename}`)])
    git(temp, ["checkout", "--detach", pr.head], token)
    applyPatch({ repoRoot: temp, patch, files: files.map(f => f.filename), expectedHead: pr.head })
    git(temp, ["-c", "user.name=Stoquify Ship", "-c", "user.email=stoquify-ship@users.noreply.github.com",
      "-c", "commit.gpgsign=false", "commit", "-m", "fix: address Stoquify Ship review"])
    if (!await beforePush()) throw new Error("Pull request evidence changed before patch publication")
    git(temp, ["push", `--force-with-lease=${ref}:${pr.head}`, "origin", `HEAD:${ref}`], token)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function stillCurrent(api, expected) {
  const pr = await api.request(`/pulls/${expected.remote.number}`)
  return pr.state === "open" && pr.draft === false && pr.head.sha === expected.pr.head && pr.base.sha === expected.pr.base &&
    pr.head.ref === expected.remote.head.ref && pr.head.repo?.full_name === expected.remote.head.repo?.full_name &&
    pr.base.ref === expected.remote.base.ref && pr.base.repo?.full_name === expected.remote.base.repo?.full_name &&
    pr.mergeable_state === expected.pr.mergeableState
}

async function publish(api, config, entries, { token, cwd, gitWrite = remoteGit } = {}) {
  const { default_branch: branch } = await api.request("")
  for (const entry of entries) {
    const number = numbered(entry.number)
    if (!number) throw new Error("Invalid planned pull request")
    if (config.pilot && number !== config.pilot) continue
    const snap = await snapshot(api, number, config, branch)
    if (!snap || snap.pr.head !== entry.head || snap.pr.base !== entry.base || snap.evidenceKey !== entry.evidenceKey ||
        alreadyReconciled(snap) || snap.state.invalid) continue
    const result = readResult(entry.result, snap.files, snap.input.canRepair)
    const review = { head: snap.pr.head, base: snap.pr.base, verdict: result.verdict, findings: result.findings }
    const feedback = { ...snap.feedback, actionable: snap.feedback.actionable && result.verdict !== "clean" }
    const decision = decide({ pr: snap.pr, files: snap.files, review, ci: snap.ci, feedback,
      attempts: snap.state.attempts, mode: config.mode })
    let attempts = snap.state.attempts
    const priorMutations = snap.state.evidenceKey === snap.evidenceKey ? snap.state.mutationAttempts ?? 0 : 0
    let noted = ""
    if (decision.action === "repair" && !result.patch) {
      decision.action = "hold"
      noted = "No bounded repair was available for this evidence."
    }
    if (decision.action === "merge" && !await strictProtection(api, branch)) {
      decision.action = "hold"
      noted = "The base branch must enforce strict required checks for administrators."
    }
    const writes = ["repair", "update", "merge"]
    if (writes.includes(decision.action) && priorMutations >= 2) {
      decision.action = "hold"
      noted = "The retry limit for this exact evidence was reached."
    }
    if (!await stillCurrent(api, snap)) continue
    if (decision.action === "repair" || decision.action === "update") attempts++
    const mutationAttempts = priorMutations + Number(writes.includes(decision.action))
    const pendingUntil = writes.includes(decision.action) ? Date.now() + RETRY_DELAY_MS : null
    await report(api, snap, decision, review, attempts, noted, { mutationAttempts, pendingUntil })
    const fresh = async () => {
      const current = await snapshot(api, number, config, branch)
      return current?.evidenceKey === snap.evidenceKey && await stillCurrent(api, snap)
    }
    if (!writes.includes(decision.action)) continue

    try {
      if (!await fresh()) throw new Error("Pull request evidence changed before the operation")
      if (decision.action === "repair") await gitWrite(cwd, snap, config, token, result.patch, fresh)
      if (decision.action === "update") {
        await gitWrite(cwd, snap, config, token, "")
        if (!await fresh()) throw new Error("Pull request evidence changed before the branch update")
        await api.request(`/pulls/${number}/update-branch`, { method: "PUT", body: { expected_head_sha: snap.pr.head } })
      }
      if (decision.action === "merge") {
        await gitWrite(cwd, snap, config, token, "")
        if (!await fresh()) throw new Error("Pull request evidence changed before the merge")
        const merged = await api.request(`/pulls/${number}/merge`, { method: "PUT", body: { sha: snap.pr.head, merge_method: "squash" } })
        if (merged.merged !== true) throw new Error("GitHub declined merge under branch rules")
        console.log(`Merged PR #${number} at ${snap.pr.head}`)
      }
    } catch (error) {
      console.error(`Stoquify Ship stopped for PR #${number}: ${error.message}`)
      const transient = /HTTP (429|5\d\d)\b|\b(?:timed out|fetch failed|Git (?:fetch|push) failed)\b/i.test(error.message)
      const next = transient && mutationAttempts < 2 && (decision.action === "merge" || attempts < 2) ? pendingUntil : null
      const status = next ? "GitHub operation did not complete. A scheduled reconciliation can retry once." : "GitHub operation did not complete."
      await report(api, snap, { action: "hold", reason: status }, review, attempts, error.message, { mutationAttempts, pendingUntil: next })
      process.exitCode = 1
      continue
    }
    const outcomes = { repair: "Repair pushed. Awaiting new CI.", update: "Branch update requested. Awaiting a new head.", merge: "GitHub confirmed the merge." }
    await report(api, snap, decision, review, attempts, outcomes[decision.action], { mutationAttempts })
  }
}

async function main(command, env) {
  if (!env.SHIP_PLAN) throw new Error("SHIP_PLAN path is required")
  if (command === "review") {
    if (!existsSync(env.SHIP_PLAN)) return
    const entries = JSON.parse(readFileSync(env.SHIP_PLAN, "utf8"))
    for (const entry of entries) {
      if (entry.result) continue
      if (!env.OPENAI_API_KEY) throw new Error("Stoquify Ship OpenAI API key is missing")
      entry.result = await reviewChange(entry.input, { key: env.OPENAI_API_KEY, model: env.SHIP_MODEL || "gpt-6.2-sol" })
    }
    const publication = entries.map(({ input, ...entry }) => entry)
    writeFileSync(env.SHIP_PLAN, JSON.stringify(publication), { mode: 0o600 })
    return
  }
  const config = settings(env)
  const api = githubClient(config.repo, env.SHIP_TOKEN)
  if (command === "plan") {
    const entries = await plan(api, config, env)
    if (entries.length) writeFileSync(env.SHIP_PLAN, JSON.stringify(entries), { mode: 0o600 })
    return
  }
  if (command === "publish") {
    if (config.mode !== "observe" && !env.SHIP_APP_SLUG) throw new Error("An installation token is required for automated writes")
    const entries = JSON.parse(readFileSync(env.SHIP_PLAN, "utf8"))
    if (!Array.isArray(entries) || entries.length > MAX_PER_RUN) throw new Error("Invalid run plan")
    await publish(api, config, entries, { token: env.SHIP_TOKEN, cwd: process.cwd() })
    return
  }
  throw new Error("Usage: node scripts/stoquify-ship/run.cjs plan|review|publish")
}

module.exports = { settings, targets, savedState, snapshot, planEntry, publish, main }

if (require.main === module) main(process.argv[2], process.env).catch(error => {
  console.error(`Stoquify Ship: ${error.message}`)
  process.exitCode = 1
})
