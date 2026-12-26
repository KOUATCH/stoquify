'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { classifyFiles, decide } = require('./policy.cjs')

const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const other = 'c'.repeat(40)
const guide = { filename: 'docs/dashboard-user-guide/dashboard-user-guide.md', status: 'modified' }
const ui = { filename: 'components/ui/badge.tsx', status: 'modified' }

function input(overrides = {}) {
  return {
    mode: 'merge',
    pr: { head, base, state: 'open', draft: false, sameRepo: true, authorAllowed: true, mergeable: true, mergeableState: 'clean' },
    files: [guide],
    review: { head, base, verdict: 'clean', findings: [] },
    ci: { head, base, state: 'pass' },
    feedback: { changesRequested: false, actionable: false },
    attempts: 0,
    ...overrides,
  }
}

test('only explicitly supported documentation can merge and display primitives permit repair', () => {
  assert.equal(classifyFiles([guide]).autoMerge, true)
  assert.equal(classifyFiles([{ filename: 'docs/dashboard-user-guide/quick-start.md', status: 'added' }]).autoMerge, true)
  assert.equal(classifyFiles([ui]).remediation, true)
  assert.equal(classifyFiles([guide, ui]).autoMerge, false)
  assert.equal(classifyFiles([{ ...ui, status: 'added' }]).remediation, false)

  for (const filename of [
    'README.md', 'docs/dashboard-user-guide/AGENTS.md', 'docs/dashboard-user-guide/workflows.md',
    'docs/dashboard-user-guide/security.md', 'docs/dashboard-user-guide/payment.md', 'docs/ecc/WORKFLOW.md',
    'components/ui/button.tsx', 'components/ui/input-otp.tsx', 'components/ui/index.ts',
    'services/purchasing/payment.ts', '.github/workflows/ci.yml', 'package.json',
  ]) {
    const result = classifyFiles([guide, { filename, status: 'modified' }])
    assert.equal(result.remediation, false, filename)
    assert.equal(result.autoMerge, false, filename)
  }
})

test('empty, ambiguous, duplicate, or structural file changes cannot mutate', () => {
  for (const files of [
    undefined, [], Array(1), [null], [{ filename: guide.filename }],
    [guide, { filename: guide.filename.toUpperCase(), status: 'modified' }],
    [{ ...guide, status: 'removed' }],
    [{ ...guide, status: 'renamed', previous_filename: 'README.md' }],
    [{ ...guide, previous_filename: 'README.md' }],
    [{ ...guide, filename: 'docs/dashboard-user-guide/../workflow.md' }],
    [{ ...guide, filename: '/docs/dashboard-user-guide/onboarding.md' }],
    [{ ...guide, filename: 'docs/dashboard-user-guide/onboarding.md\n' }],
    [{ ...guide, filename: 'docs\\dashboard-user-guide\\onboarding.md' }],
  ]) {
    assert.deepEqual([classifyFiles(files).remediation, classifyFiles(files).autoMerge], [false, false])
  }
})

test('a clean exact-revision documentation PR merges only in merge mode', () => {
  assert.equal(decide(input()).action, 'merge')
  assert.equal(decide(input({ files: [ui] })).action, 'hold')
  assert.equal(decide(input({ mode: 'repair' })).action, 'observe')
  assert.equal(decide(input({ mode: 'observe' })).action, 'observe')
  assert.equal(decide(input({ mode: 'unknown' })).action, 'hold')
})

test('missing, changed, or mismatched evidence cannot merge', () => {
  for (const overrides of [
    { review: undefined },
    { review: { ...input().review, head: other } },
    { review: { ...input().review, findings: ['Found a regression'] } },
    { ci: undefined },
    { ci: { ...input().ci, base: other } },
    { ci: { ...input().ci, state: 'pending' } },
    { ci: { ...input().ci, state: 'skipped' } },
  ]) {
    assert.equal(decide(input(overrides)).action, 'wait')
  }
})

test('untrusted, closed, draft, and GitHub-blocked pull requests cannot merge', () => {
  for (const overrides of [
    { head: 'HEAD' }, { head: `${head}\n` }, { base: head }, { sameRepo: false }, { draft: true }, { authorAllowed: false },
    { state: 'closed' }, { mergeable: false }, { mergeable: null }, { mergeableState: 'blocked' },
  ]) {
    assert.equal(decide(input({ pr: { ...input().pr, ...overrides } })).action, 'hold')
  }
})

test('scoped, current failures and findings can repair within the attempt budget', () => {
  const ci = { head, base, state: 'fail' }
  const review = { head, base, verdict: 'actionable', findings: ['Badge label is truncated.'] }
  assert.equal(decide(input({ mode: 'repair', files: [ui], ci, attempts: 1 })).action, 'repair')
  assert.equal(decide(input({ files: [ui], review })).action, 'repair')
  assert.equal(decide(input({ ci, attempts: 2 })).action, 'hold')
  assert.equal(decide(input({ ci, attempts: undefined })).action, 'hold')
  assert.equal(decide(input({ ci, files: [{ filename: 'package.json', status: 'modified' }] })).action, 'hold')
  assert.equal(decide(input({ ci: { ...ci, head: other }, review: { ...review, base: other } })).action, 'wait')
  assert.equal(decide(input({ ci, review: { ...review, verdict: 'blocked' } })).action, 'hold')
})

test('requested changes block merge and verified actionable feedback can trigger bounded repairs', () => {
  assert.equal(decide(input({ feedback: { changesRequested: true, actionable: false } })).action, 'hold')
  assert.equal(decide(input({ feedback: { changesRequested: true, actionable: true } })).action, 'repair')
  assert.equal(decide(input({ feedback: { changesRequested: false } })).action, 'hold')
  assert.equal(decide(input({ feedback: undefined })).action, 'hold')
})

test('clean, eligible branches that are behind require an update and fresh evidence', () => {
  const behind = { ...input().pr, mergeableState: 'behind' }
  assert.equal(decide(input({ pr: behind })).action, 'update')
  assert.equal(decide(input({ pr: behind, attempts: 1 })).action, 'update')
  assert.equal(decide(input({ pr: behind, attempts: 2 })).action, 'hold')
  assert.equal(decide(input({ pr: behind, ci: { head, base, state: 'pending' } })).action, 'update')
  assert.equal(decide(input({ pr: behind, ci: { head, base: other, state: 'pass' } })).action, 'update')
  assert.equal(decide(input({ pr: behind, ci: undefined, feedback: { changesRequested: true, actionable: false } })).action, 'hold')
  assert.equal(decide(input({ mode: 'repair', files: [ui], pr: behind })).action, 'update')
  assert.equal(decide(input({ pr: { ...behind, mergeable: false } })).action, 'hold')
  assert.equal(decide(input({ pr: { ...behind, head: other } })).action, 'wait')
  assert.equal(decide(input({ pr: behind, files: [{ filename: 'package.json', status: 'modified' }] })).action, 'hold')
})
