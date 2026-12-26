const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const MAX_PATCH_BYTES = 120_000
const MAX_PATCH_FILES = 12
const NO_NEWLINE = '\\ No newline at end of file'
const FILE_HEADER = /^diff --git a\/([A-Za-z0-9._/-]+) b\/\1$/
const INDEX_HEADER = /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: 100(?:644|755))?$/
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:[ \t].*)?$/

function safePath(file) {
  return file.split('/').every(segment => segment.length > 0 && !segment.endsWith('.') &&
    segment.toLowerCase() !== '.git' && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))
}

function countHunk(lines, cursor) {
  const header = HUNK_HEADER.exec(lines[cursor++])
  if (!header) throw new Error('Malformed patch hunk header')

  let before = Number(header[1] ?? 1)
  let after = Number(header[2] ?? 1)
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) throw new Error('Invalid patch hunk line count')
  let changed = false
  while (before > 0 || after > 0) {
    const marker = lines[cursor++]?.[0]
    switch (marker) {
      case ' ':
        before--
        after--
        break
      case '-':
        before--
        changed = true
        break
      case '+':
        after--
        changed = true
        break
      default:
        throw new Error('Malformed patch hunk body')
    }
    if (before < 0 || after < 0) throw new Error('Patch hunk line count does not match its header')
    if (lines[cursor] === NO_NEWLINE) cursor++
  }
  if (!changed) throw new Error('Patch hunk has no textual changes')
  return cursor
}

function validatePatch({ patch, files, maxBytes = MAX_PATCH_BYTES, maxFiles = MAX_PATCH_FILES }) {
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string')) {
    throw new Error('Patch requires an explicit list of permitted paths')
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) {
    throw new Error('Invalid patch limit')
  }
  if (typeof patch !== 'string' && !Buffer.isBuffer(patch)) throw new Error('Patch must be text')
  const bytes = Buffer.byteLength(patch)
  if (bytes === 0 || bytes > maxBytes) throw new Error('Patch is empty or exceeds its byte limit')

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const text = decoder.decode(typeof patch === 'string' ? Buffer.from(patch) : patch)
  if (text.includes('\0') || !text.endsWith('\n')) throw new Error('Patch must be newline-terminated text')

  const lines = text.slice(0, -1).split('\n')
  const permitted = new Set(files)
  const seen = new Set()
  const touched = []
  let cursor = 0
  while (cursor < lines.length) {
    const file = FILE_HEADER.exec(lines[cursor++])?.[1]
    if (!file || !safePath(file) || !permitted.has(file)) throw new Error('Invalid or unauthorized patch path')
    const folded = file.toLowerCase()
    if (seen.has(folded)) throw new Error('Duplicate or conflicting patch path')
    seen.add(folded)
    touched.push(file)
    if (touched.length > maxFiles) throw new Error('Patch exceeds its file limit')

    if (INDEX_HEADER.test(lines[cursor])) cursor++
    if (lines[cursor++] !== `--- a/${file}` || lines[cursor++] !== `+++ b/${file}`) {
      throw new Error('Only same-path textual file modifications are permitted')
    }
    cursor = countHunk(lines, cursor)
    while (lines[cursor]?.startsWith('@@ ')) cursor = countHunk(lines, cursor)
  }
  return touched
}

function gitAt(cwd) {
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null'
  Object.assign(gitEnv, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  })

  return (args, { input, statuses = [0] } = {}) => {
    const result = spawnSync('git', [
      '-c', 'core.fsmonitor=false', '-c', 'core.protectNTFS=true', '-c', 'core.protectHFS=true',
      '-c', `core.attributesFile=${nullDevice}`, ...args,
    ], { cwd, input, env: gitEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    if (result.error || !statuses.includes(result.status)) {
      throw new Error(`Git ${args[0]} failed (${result.error?.code ?? result.status ?? result.signal})`)
    }
    return result
  }
}

function assertRegularFile(root, file) {
  const segments = file.split('/')
  const basename = segments.pop()
  let directory = root
  for (const segment of segments) {
    directory = path.join(directory, segment)
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('Patch path crosses a non-directory')
  }
  if (!fs.lstatSync(path.join(directory, basename)).isFile()) throw new Error('Patch target is not a regular file')
}

function assertStagedPatch(git, touched) {
  const raw = git(['diff', '--cached', '--raw', '--no-renames', '--no-ext-diff', '--no-abbrev', '-z']).stdout
  const entries = raw.split('\0')
  if (entries.pop() !== '' || entries.length !== touched.length * 2) throw new Error('Unexpected staged patch scope')

  const expected = new Set(touched)
  for (let index = 0; index < entries.length; index += 2) {
    if (!/^:(100644|100755) \1 [0-9a-f]+ [0-9a-f]+ M$/.test(entries[index]) || !expected.delete(entries[index + 1])) {
      throw new Error('Staged patch contains an unauthorized change')
    }
  }
}

// The caller owns this disposable checkout and must discard it if post-apply verification fails.
function applyPatch({ repoRoot, patch, files, expectedHead, maxBytes, maxFiles }) {
  if (typeof expectedHead !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedHead)) {
    throw new Error('Patch application requires the exact expected head SHA')
  }
  const touched = validatePatch({ patch, files, maxBytes, maxFiles })
  const cwd = fs.realpathSync.native(repoRoot)
  const git = gitAt(cwd)
  const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']
  const head = () => git(['rev-parse', '--verify', 'HEAD']).stdout.trim()
  const topLevel = fs.realpathSync.native(git(['rev-parse', '--show-toplevel']).stdout.trimEnd())

  if (path.relative(cwd, topLevel) !== '') throw new Error('Patch application requires the repository root')
  if (git(['symbolic-ref', '--quiet', 'HEAD'], { statuses: [0, 1] }).status !== 1 || head() !== expectedHead) {
    throw new Error('Patch application requires a detached checkout at the expected head SHA')
  }
  if (git(statusArgs).stdout !== '') throw new Error('Patch application requires a clean checkout')
  for (const file of touched) assertRegularFile(cwd, file)

  const options = { input: patch }
  git(['apply', '--index', '--check', '--whitespace=nowarn', '-'], options)
  git(['apply', '--index', '--whitespace=nowarn', '-'], options)
  assertStagedPatch(git, touched)

  const status = git(statusArgs).stdout.split('\0').slice(0, -1).sort()
  const staged = touched.map(file => `M  ${file}`).sort()
  if (head() !== expectedHead || JSON.stringify(status) !== JSON.stringify(staged)) {
    throw new Error('Checkout changed during patch application')
  }
  return touched
}

module.exports = { validatePatch, applyPatch }
