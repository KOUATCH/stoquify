const API = "https://api.github.com"
const PAGE = 100
const ciWorkflow = "ci.yml"
const requiredJobs = [
  "Agent Workflow Contract",
  "Verify Repo",
  "Close Assurance Browser Smoke",
  "Command Agent Enabled Pilot Certification",
]

function githubClient(repo, token, fetchImpl = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !token) throw new Error("GitHub repository and token are required")
  const prefix = `/repos/${repo}`
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  }
  async function request(path, { method = "GET", body } = {}) {
    const response = await fetchImpl(`${API}${prefix}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`GitHub ${method} failed with HTTP ${response.status} (${path.split("?")[0]})`)
    return response.status === 204 ? null : response.json()
  }

  async function list(path, key, maxPages = 3) {
    const result = []
    for (let page = 1; page <= maxPages; page++) {
      const data = await request(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`)
      const items = key ? data?.[key] : data
      if (!Array.isArray(items)) throw new Error("GitHub response was not a list")
      result.push(...items)
      if (items.length < PAGE) return result
    }
    throw new Error("GitHub evidence exceeded the pagination limit")
  }

  async function jobLog(id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid CI job ID")
    const status = await fetchImpl(`${API}${prefix}/actions/jobs/${id}/logs`, {
      headers, redirect: "manual", signal: AbortSignal.timeout(8_000),
    })
    if (status.status !== 302 || !status.headers.get("location")) return ""
    const signed = new URL(status.headers.get("location"))
    if (signed.protocol !== "https:" || signed.username || signed.password || signed.port ||
        !/\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(signed.hostname)) return ""
    const maxBytes = 128 * 1024
    const log = await fetchImpl(signed, { headers: { Range: `bytes=-${maxBytes}` }, redirect: "error", signal: AbortSignal.timeout(12_000) })
    if (!log.ok || !log.body) return ""
    const reader = log.body.getReader()
    const chunks = []
    let bytes = 0
    try {
      while (bytes < maxBytes) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value.subarray(0, maxBytes - bytes))
        chunks.push(chunk)
        bytes += chunk.length
      }
    } finally {
      await reader.cancel()
    }
    return Buffer.concat(chunks).toString("utf8")
  }

  return { request, list, jobLog }
}

const shaPattern = /^[0-9a-f]{40}$/
const trustedAssociations = new Set(["OWNER", "MEMBER", "COLLABORATOR"])

async function currentCi(api, pr, repo) {
  const state = (status, details = {}) => ({ head: pr.head.sha, base: pr.base.sha, state: status, ...details })
  if (!shaPattern.test(pr.merge_commit_sha ?? "")) return state("unknown")
  const workflow = await api.request(`/actions/workflows/${ciWorkflow}`)
  if (!Number.isInteger(workflow?.id) || workflow.path !== `.github/workflows/${ciWorkflow}`) return state("unknown")
  const query = new URLSearchParams({ branch: pr.head.ref, head_sha: pr.head.sha, event: "pull_request", per_page: "20" })
  const { workflow_runs: runs } = await api.request(`/actions/workflows/${workflow.id}/runs?${query}`)
  const run = runs?.find(candidate => candidate.workflow_id === workflow.id && candidate.event === "pull_request" &&
    candidate.head_repository?.full_name === repo && candidate.head_sha === pr.head.sha &&
    candidate.pull_requests?.some(association => association.number === pr.number && association.head.sha === pr.head.sha &&
      association.base.sha === pr.base.sha && association.base.ref === pr.base.ref))
  if (!Number.isInteger(run?.id) || !Number.isInteger(run?.run_attempt)) return state("unknown")
  const identity = { runId: run.id, attempt: run.run_attempt, merge: pr.merge_commit_sha }
  if (run.status !== "completed") return state("pending", identity)
  const commit = await api.request(`/git/commits/${pr.merge_commit_sha}`)
  if (commit.parents?.length !== 2 || commit.parents[0].sha !== pr.base.sha || commit.parents[1].sha !== pr.head.sha) return state("unknown")

  const jobs = await api.list(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs", 1)
  const evidence = []
  for (const name of requiredJobs) {
    const matches = jobs.filter(job => job.name === name && job.status === "completed")
    if (matches.length !== 1) return state("unknown")
    const job = matches[0]
    const details = { name, jobId: job.id, outcome: job.conclusion, failedSteps: job.steps?.filter(step => step.conclusion === "failure").map(step => step.name) ?? [] }
    const check = job.check_run_url?.match(/^https:\/\/api\.github\.com\/repos\/[\w.-]+\/[\w.-]+\/check-runs\/(\d+)$/)?.[1]
    if (job.conclusion === "failure" && check) {
      try {
        const annotations = await api.request(`/check-runs/${check}/annotations?per_page=15`)
        details.annotations = annotations.filter(item => item.annotation_level === "failure").map(item => ({
          path: item.path, line: item.start_line, message: String(item.message ?? "").slice(0, 800),
        }))
      } catch {
        details.annotations = []
      }
    }
    evidence.push(details)
  }
  if (run.conclusion === "success" && evidence.every(job => job.outcome === "success")) return state("pass", { ...identity, jobs: evidence })
  if (run.conclusion === "failure" && evidence.some(job => job.outcome === "failure")) return state("fail", { ...identity, jobs: evidence })
  return state("unknown", { ...identity, jobs: evidence })
}

async function currentFeedback(api, pr) {
  const reviews = await api.list(`/pulls/${pr.number}/reviews`)
  const latest = new Map()
  for (const review of reviews) {
    if (review.user?.type === "User" && trustedAssociations.has(review.author_association) &&
        ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
      latest.set(review.user.login, review)
    }
  }
  const blockers = [...latest.values()].filter(review => review.state === "CHANGES_REQUESTED")
  const comments = await api.list(`/pulls/${pr.number}/comments`)
  const current = comments.filter(comment => comment.commit_id === pr.head.sha && Number.isInteger(comment.line) &&
    comment.user?.type === "User" && trustedAssociations.has(comment.author_association))
  return {
    changesRequested: blockers.length > 0,
    actionable: blockers.some(review => review.commit_id === pr.head.sha) || current.length > 0,
    items: [...blockers, ...current].slice(-15).map(item => ({
      id: item.id, edited: item.updated_at ?? item.submitted_at, head: item.commit_id, path: item.path, line: item.line, body: item.body?.slice(0, 1_500),
    })),
  }
}

module.exports = { githubClient, currentCi, currentFeedback, shaPattern }
