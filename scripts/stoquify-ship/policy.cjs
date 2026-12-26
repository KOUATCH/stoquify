'use strict'

const MAX_REPAIR_ATTEMPTS = 2
const SHA = /^[a-f0-9]{40}$/
const PATH_SEGMENT_FIRST = /^[a-zA-Z0-9]/
const FORBIDDEN_PATH_CHAR = /[^a-zA-Z0-9._-]/
const USER_GUIDE = /^docs\/dashboard-user-guide\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/
const RESERVED_DOC = /(?:agents|claude|codex|security|policy|controls?|workflow|technical|evidence|role|release|approval|payment|payroll|finance|accounting)/i
const DISPLAY_PRIMITIVE = /^components\/ui\/(?:alert|avatar|badge|card|label|progress|separator|skeleton|tooltip)\.tsx$/

function isUnambiguousFile(file) {
  return file && typeof file.filename === 'string' &&
    file.filename.split('/').every(segment => PATH_SEGMENT_FIRST.test(segment) && !FORBIDDEN_PATH_CHAR.test(segment) && !segment.endsWith('.')) &&
    (file.status === 'modified' || file.status === 'added') && file.previous_filename == null
}

function isUserGuide(file) {
  return USER_GUIDE.test(file.filename) && !RESERVED_DOC.test(file.filename.split('/').at(-1))
}

function classifyFiles(files) {
  if (!Array.isArray(files) || files.length === 0 || !Array.from(files).every(isUnambiguousFile)) {
    return { remediation: false, autoMerge: false, reason: 'Empty, ambiguous, or structural file changes.' }
  }
  if (new Set(files.map(file => file.filename.toLowerCase())).size !== files.length) {
    return { remediation: false, autoMerge: false, reason: 'Duplicate or case-aliased file paths.' }
  }
  if (files.every(isUserGuide)) {
    return { remediation: true, autoMerge: true, reason: 'User-guide Markdown only.' }
  }
  if (files.every(file => isUserGuide(file) || (file.status === 'modified' && DISPLAY_PRIMITIVE.test(file.filename)))) {
    return { remediation: true, autoMerge: false, reason: 'User-guide Markdown and existing display primitives.' }
  }
  return { remediation: false, autoMerge: false, reason: 'One or more paths require an owner to review changes.' }
}

function matchesRevision(evidence, pr) {
  return evidence?.head === pr.head && evidence?.base === pr.base
}

function isRevision(value) {
  return typeof value === 'string' && value.length === 40 && SHA.test(value)
}

function validReview(review, pr) {
  if (!matchesRevision(review, pr) || !Array.isArray(review.findings)) return 'unknown'
  if (review.verdict === 'clean' && review.findings.length === 0) return 'clean'
  if (review.verdict === 'actionable' && review.findings.length > 0) return 'actionable'
  if (review.verdict === 'blocked') return 'blocked'
  return 'unknown'
}

function decide({ pr, files, review, ci, feedback, attempts, mode } = {}) {
  const scope = classifyFiles(files)
  if (mode === 'observe') return { action: 'observe', reason: scope.reason }
  if (mode !== 'repair' && mode !== 'merge') return { action: 'hold', reason: 'Automation mode is unknown.' }
  if (pr?.state !== 'open' || pr.draft !== false || pr.sameRepo !== true || pr.authorAllowed !== true) {
    return { action: 'hold', reason: 'An open non-draft PR from an authorized same-repository author is required.' }
  }
  if (!isRevision(pr.head) || !isRevision(pr.base) || pr.head === pr.base) {
    return { action: 'hold', reason: 'Distinct, exact head and base revisions are required.' }
  }
  if (typeof feedback?.changesRequested !== 'boolean' || typeof feedback.actionable !== 'boolean' ||
      !Number.isSafeInteger(attempts) || attempts < 0) {
    return { action: 'hold', reason: 'Feedback or repair history is incomplete.' }
  }

  const verdict = validReview(review, pr)
  const ciState = matchesRevision(ci, pr) ? ci.state : 'unknown'
  if (verdict === 'blocked') return { action: 'hold', reason: 'The current review requires owner attention.' }

  if (verdict === 'actionable' || feedback.actionable || ciState === 'fail') {
    if (!scope.remediation) return { action: 'hold', reason: scope.reason }
    if (attempts >= MAX_REPAIR_ATTEMPTS) return { action: 'hold', reason: 'The repair limit has been reached.' }
    return { action: 'repair', reason: 'Current review feedback or CI failure is eligible for repair.' }
  }
  if (feedback.changesRequested) return { action: 'hold', reason: 'A reviewer has outstanding requested changes.' }
  if (verdict === 'clean' && pr.mergeable === true && pr.mergeableState === 'behind' && scope.remediation) {
    if (attempts >= MAX_REPAIR_ATTEMPTS) return { action: 'hold', reason: 'The repair and update limit has been reached.' }
    return { action: 'update', reason: 'The reviewed branch can be updated with the current base.' }
  }
  if (verdict !== 'clean' || ciState !== 'pass') {
    return { action: 'wait', reason: 'A clean review and passing CI for the current revisions are required.' }
  }

  if (mode === 'repair') return { action: 'observe', reason: 'Review and CI are clear. Repair mode ends here.' }
  if (!scope.autoMerge) return { action: 'hold', reason: scope.reason }
  if (pr.mergeable !== true || pr.mergeableState !== 'clean') {
    return { action: 'hold', reason: 'GitHub has not reported the current pull request as clean and mergeable.' }
  }
  return { action: 'merge', reason: 'Current review, required CI, feedback, and approved paths permit merge.' }
}

module.exports = { classifyFiles, decide }
