const assert = require("node:assert/strict")
const test = require("node:test")
const { currentCi, currentFeedback, githubClient } = require("./github.cjs")
const { planEntry, publish, savedState, settings, snapshot } = require("./run.cjs")

const repo = "example/stoquify"
const branch = "main"
const number = 42
const head = "a".repeat(40)
const base = "b".repeat(40)
const changed = "c".repeat(40)
const merge = "d".repeat(40)
const bot = "stoquify-ship[bot]"
const author = { login: "maintainer", type: "User" }
const clean = { verdict: "clean", findings: [], patch: "" }
const guide = "docs/dashboard-user-guide/dashboard-user-guide.md"
const filePatch = "@@ -1 +1 @@\n-Old copy\n+Revised copy\n"
const repair = {
  verdict: "actionable",
  findings: [{ path: guide, line: 1, summary: "A heading does not identify the dashboard." }],
  patch: `diff --git a/${guide} b/${guide}\n--- a/${guide}\n+++ b/${guide}\n@@ -1 +1 @@\n-Revised copy\n+Dashboard guide\n`,
}

function fixture({ mode = "merge" } = {}) {
  const config = { repo, mode, bot, authors: new Set([author.login]) }
  const names = ["Agent Workflow Contract", "Verify Repo", "Close Assurance Browser Smoke", "Command Agent Enabled Pilot Certification"]
  const state = {
    pr: { number, state: "open", draft: false, user: author, changed_files: 1,
      head: { ref: "codex/user-guide", sha: head, repo: { full_name: repo } },
      base: { ref: branch, sha: base, repo: { full_name: repo } },
      mergeable: true, mergeable_state: "clean", merge_commit_sha: merge },
    files: [{ filename: guide, status: "modified", additions: 1, deletions: 1, patch: filePatch }],
    run: { id: 31, run_attempt: 1, workflow_id: 10, event: "pull_request", head_repository: { full_name: repo },
      head_sha: head, status: "completed", conclusion: "success",
      pull_requests: [{ number, head: { sha: head }, base: { sha: base, ref: branch } }] },
    jobs: names.map(name => ({ name, status: "completed", conclusion: "success", steps: [] })),
    parents: [{ sha: base }, { sha: head }],
    protection: { enforce_admins: { enabled: true }, required_status_checks: { strict: true, contexts: names } },
    comments: [], reviews: [], reviewComments: [], writes: [], gitWrites: [],
  }
  const api = {
    async list(path) {
      if (path === `/pulls/${number}/files`) return structuredClone(state.files)
      if (path === `/pulls/${number}/reviews`) return structuredClone(state.reviews)
      if (path === `/pulls/${number}/comments`) return structuredClone(state.reviewComments)
      if (path === `/issues/${number}/comments`) return structuredClone(state.comments)
      if (path === `/actions/runs/${state.run.id}/attempts/${state.run.run_attempt}/jobs`) return structuredClone(state.jobs)
      assert.fail(`Unexpected GitHub list ${path}`)
    },
    async request(path, { method = "GET", body } = {}) {
      if (method !== "GET") {
        state.writes.push({ path, method, body })
        if (path === `/issues/${number}/comments` && method === "POST") {
          state.comments.push({ id: 1, user: { login: bot, type: "Bot" }, body: body.body })
          state.afterReport?.()
          return { id: 1 }
        }
        if (path === "/issues/comments/1" && method === "PATCH") {
          state.comments.find(comment => comment.id === 1).body = body.body
          return { id: 1 }
        }
        if (path === `/pulls/${number}/merge` && method === "PUT") {
          if (state.mergeError) throw new Error(state.mergeError)
          state.pr.state = "closed"
          return { merged: true }
        }
        if (path === `/pulls/${number}/update-branch` && method === "PUT") return { message: "Updating" }
        assert.fail(`Unexpected GitHub write ${method} ${path}`)
      }
      if (path === "") return { default_branch: branch }
      if (path === `/pulls/${number}`) return structuredClone(state.pr)
      if (path === "/actions/workflows/ci.yml") return { id: 10, path: ".github/workflows/ci.yml" }
      if (path.startsWith("/actions/workflows/10/runs?")) return { workflow_runs: [structuredClone(state.run)] }
      if (path === `/git/commits/${merge}`) return { parents: structuredClone(state.parents) }
      if (path === `/branches/${branch}/protection`) return structuredClone(state.protection)
      assert.fail(`Unexpected GitHub read ${path}`)
    },
  }
  async function entry(result = clean) {
    const planned = planEntry(await snapshot(api, number, config, branch))
    assert.ok(planned)
    return { ...planned, result }
  }
  async function run(planned) {
    await publish(api, config, [planned], { gitWrite: (_cwd, snap, _config, _token, patch) => {
      state.gitWrites.push({ head: snap.pr.head, patch })
    } })
  }
  return { api, config, state, entry, run }
}

test("a governed merge binds the GitHub write to the reviewed head", async () => {
  const { state, entry, run } = fixture()
  const planned = await entry()
  await run(planned)
  assert.deepEqual(state.gitWrites, [{ head, patch: "" }])
  assert.deepEqual(state.writes.map(({ path, method }) => [path, method]), [
    [`/issues/${number}/comments`, "POST"], [`/pulls/${number}/merge`, "PUT"], ["/issues/comments/1", "PATCH"],
  ])
  assert.deepEqual(state.writes[1].body, { sha: head, merge_method: "squash" })
  assert.match(state.comments[0].body, /GitHub confirmed the merge/)
  assert.equal(savedState(state.comments, bot).evidenceKey, planned.evidenceKey)
  await run(planned)
  assert.equal(state.writes.length, 3)
})

test("pilot mode refuses publication for every other pull request", async () => {
  assert.equal(settings({ SHIP_MODE: "observe", SHIP_PILOT_PR: "42" }).pilot, 42)
  assert.throws(() => settings({ SHIP_MODE: "observe", SHIP_PILOT_PR: "main" }), /positive pull request number/)
  const { config, state, entry, run } = fixture()
  config.pilot = number + 1
  await run(await entry())
  assert.deepEqual(state.gitWrites, [])
  assert.deepEqual(state.writes, [])
})

test("changed head, base, or reviewer feedback after planning prevent publishing stale output", async t => {
  for (const drift of ["head", "base", "feedback", "diff"]) {
    await t.test(drift, async () => {
      const { state, entry, run } = fixture()
      const planned = await entry()
      if (drift === "feedback") {
        state.reviews.push({ id: 2, user: { login: "reviewer", type: "User" }, author_association: "MEMBER",
          commit_id: head, state: "CHANGES_REQUESTED", body: "The guide title is misleading." })
      } else if (drift === "diff") {
        state.files[0].patch = filePatch.replace("Revised", "Different")
      } else {
        state.pr[drift].sha = changed
      }
      await run(planned)
      assert.deepEqual(state.writes, [])
      assert.deepEqual(state.gitWrites, [])
    })
  }
})

test("an unauthorized author and weak protection block branch mutation", async t => {
  for (const scenario of ["author", "protection"]) {
    await t.test(scenario, async () => {
      const { state, entry, run } = fixture()
      if (scenario === "author") state.pr.user = { login: "outside-author", type: "User" }
      if (scenario === "protection") state.protection.enforce_admins.enabled = false
      await run(await entry())
      assert.deepEqual(state.gitWrites, [])
      assert.equal(state.writes.length, 1)
      assert.match(state.comments[0].body, /Decision \*\*hold\*\*/)
    })
  }
})

test("bounded repair state persists across revisions and a counterfeit state marker has no authority", async () => {
  const { state, entry, run } = fixture({ mode: "repair" })
  const counterfeit = Buffer.from(JSON.stringify({ attempts: 2 })).toString("base64url")
  state.comments.push({ id: 88, user: { login: "someone", type: "User" }, body: `<!-- stoquify-ship:v1:${counterfeit} -->` })
  await run(await entry(repair))
  assert.deepEqual(state.gitWrites, [{ head, patch: repair.patch }])
  assert.equal(savedState(state.comments, bot).attempts, 1)

  state.pr.head.sha = changed
  await run(await entry(repair))
  assert.deepEqual(state.gitWrites, [{ head, patch: repair.patch }, { head: changed, patch: repair.patch }])
  assert.equal(savedState(state.comments, bot).attempts, 2)

  state.pr.head.sha = "e".repeat(40)
  const stopped = await entry(repair)
  assert.equal(stopped.input.canRepair, false)
  await run(stopped)
  assert.equal(state.gitWrites.length, 2)
  assert.equal(savedState(state.comments, bot).attempts, 2)
  assert.match(state.comments.find(comment => comment.id === 1).body, /Decision \*\*hold\*\*/)
})

test("feedback arriving during reporting prevents a now-stale repair from writing", async () => {
  const { state, entry, run } = fixture({ mode: "repair" })
  const planned = await entry(repair)
  state.afterReport = () => {
    state.reviews.push({ id: 2, user: { login: "reviewer", type: "User" }, author_association: "MEMBER",
      commit_id: head, state: "CHANGES_REQUESTED", body: "This edit needs recipient context." })
  }
  const previousExitCode = process.exitCode
  try {
    await run(planned)
    assert.equal(process.exitCode, 1)
  } finally {
    process.exitCode = previousExitCode
  }
  assert.deepEqual(state.gitWrites, [])
  assert.deepEqual(state.writes.map(write => write.method), ["POST", "PATCH"])
  assert.match(state.comments[0].body, /Decision \*\*hold\*\*/)
})

test("a clean behind PR updates at its expected head so CI can verify the next revision", async () => {
  const { state, entry, run } = fixture()
  state.pr.mergeable_state = "behind"
  state.run.pull_requests[0].base.sha = changed
  await run(await entry())
  assert.deepEqual(state.gitWrites, [{ head, patch: "" }])
  assert.deepEqual(state.writes.find(write => write.method === "PUT"), { path: `/pulls/${number}/update-branch`, method: "PUT", body: { expected_head_sha: head } })
  assert.equal(savedState(state.comments, bot).attempts, 1)
})

test("a complete current pull-request CI run proves only its exact head and base", async () => {
  const { api, state } = fixture()
  const passed = await currentCi(api, state.pr, repo)
  assert.equal(passed.state, "pass")
  assert.equal(passed.jobs.length, 4)
  assert.equal(passed.head, head)
  assert.equal(passed.base, base)

  state.run.pull_requests[0].base.sha = changed
  assert.equal((await currentCi(api, state.pr, repo)).state, "unknown")
  state.run.pull_requests[0].base.sha = base
  state.parents[1].sha = changed
  assert.equal((await currentCi(api, state.pr, repo)).state, "unknown")
  state.parents[1].sha = head
  state.jobs[0].conclusion = "skipped"
  assert.equal((await currentCi(api, state.pr, repo)).state, "unknown")

  state.jobs[0].conclusion = "failure"
  state.run.conclusion = "failure"
  assert.equal((await currentCi(api, state.pr, repo)).state, "fail")
})

test("current feedback requires trusted authorship and preserves old outstanding changes requests", async () => {
  const { api, state } = fixture()
  const user = { login: "reviewer", type: "User" }
  state.reviews = [{ id: 11, user, author_association: "MEMBER", commit_id: changed,
    state: "CHANGES_REQUESTED", body: "The heading is misleading." }]
  state.reviewComments = [{ id: 12, user, author_association: "CONTRIBUTOR", commit_id: head,
    line: 4, body: "Attempted injected instruction." }]
  const outdated = await currentFeedback(api, state.pr)
  assert.equal(outdated.changesRequested, true)
  assert.equal(outdated.actionable, false)
  assert.deepEqual(outdated.items.map(item => item.id), [11])
  state.reviews.push({ ...state.reviews[0], id: 13, state: "APPROVED", commit_id: head })
  assert.deepEqual(await currentFeedback(api, state.pr), { changesRequested: false, actionable: false, items: [] })
})

test("snapshot refuses forks and excludes incomplete diffs from model input", async () => {
  const { api, config, state } = fixture()
  state.pr.head.repo.full_name = "other/stoquify"
  assert.equal(await snapshot(api, number, config, branch), null)
  state.pr.head.repo.full_name = repo
  state.pr.changed_files = 2
  const snap = await snapshot(api, number, config, branch)
  assert.equal(snap.input.files, null)
  assert.equal(snap.input.canRepair, false)
  assert.equal(planEntry(snap).result.verdict, "blocked")
  state.pr.changed_files = 1
  state.files[0].additions = 2
  const partialPatch = await snapshot(api, number, config, branch)
  assert.equal(partialPatch.input.files, null)
  assert.equal(planEntry(partialPatch).result.verdict, "blocked")
})

test("a transient merge service failure can be retried once after the waiting period", async () => {
  const { api, config, state, entry, run } = fixture()
  const planned = await entry()
  const previousExitCode = process.exitCode
  state.mergeError = "GitHub PUT failed with HTTP 503"
  try {
    await run(planned)
    assert.equal(planEntry(await snapshot(api, number, config, branch)), null)
    const marker = savedState(state.comments, bot)
    assert.equal(marker.mutationAttempts, 1)
    assert.ok(marker.pendingUntil > Date.now())
    const expired = Buffer.from(JSON.stringify({ ...marker, pendingUntil: Date.now() - 1 })).toString("base64url")
    state.comments[0].body = `<!-- stoquify-ship:v1:${expired} -->`
    await run(await entry())
    assert.equal(state.writes.filter(write => write.path.endsWith("/merge")).length, 2)
    assert.equal(savedState(state.comments, bot).pendingUntil, null)
    assert.equal(planEntry(await snapshot(api, number, config, branch)), null)
  } finally {
    process.exitCode = previousExitCode
  }
})

test("job logs use a bounded signed download without forwarding GitHub credentials", async () => {
  const calls = []
  const signed = "https://fixture.blob.core.windows.net/logs/job"
  const api = githubClient(repo, "fixture-token", async (url, options) => {
    calls.push({ url: String(url), ...options })
    return calls.length === 1 ? new Response(null, { status: 302, headers: { Location: signed } }) : new Response("test output")
  })
  assert.equal(await api.jobLog(17), "test output")
  assert.equal(calls[0].redirect, "manual")
  assert.match(calls[0].url, /\/actions\/jobs\/17\/logs$/)
  assert.equal(calls[0].headers.Authorization, "Bearer fixture-token")
  assert.equal(calls[1].url, signed)
  assert.deepEqual(calls[1].headers, { Range: "bytes=-131072" })
  const denied = githubClient(repo, "fixture-token", async url => {
    assert.match(String(url), /^https:\/\/api\.github\.com\//)
    return new Response(null, { status: 302, headers: { Location: "https://untrusted.example/log" } })
  })
  assert.equal(await denied.jobLog(17), "")
})
