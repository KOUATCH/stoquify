const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { applyPatch, validatePatch } = require('./patch.cjs')

const eligible = 'components/shared/label.tsx'
const patchFor = (file = eligible) => [
  `diff --git a/${file} b/${file}`,
  'index 1111111..2222222 100644',
  `--- a/${file}`,
  `+++ b/${file}`,
  '@@ -1 +1 @@',
  '-old',
  '+new',
  '',
].join('\n')

test('accepts a text-only modification at the inclusive byte and file limits', () => {
  const patch = Buffer.from(patchFor().replace('+new', '+nouveau é'))
  const request = { patch, files: [eligible], maxBytes: patch.length, maxFiles: 1 }
  assert.deepEqual(validatePatch(request), [eligible])
  assert.throws(() => validatePatch({ ...request, maxBytes: patch.length - 1 }), /byte limit/)

  const another = 'components/shared/other.tsx'
  assert.throws(() => validatePatch({ ...request, patch: patchFor() + patchFor(another),
    files: [eligible, another], maxBytes: 4096 }), /file limit/)
})

test('rejects ambiguous, unapproved, and non-regular file operations', () => {
  const examples = [
    ['a file outside the permission list', patchFor('.github/workflows/ci.yml')],
    ['a case-insensitive path alias', patchFor(eligible.toUpperCase())],
    ['a different destination', patchFor().replace(`+++ b/${eligible}`, '+++ b/components/shared/other.tsx')],
    ['quoted paths', patchFor().replace(`a/${eligible}`, `"a/${eligible}"`)],
    ['traversal', patchFor('components/../other.tsx')],
    ['repeated separators', patchFor('components//other.tsx')],
    ['Git metadata', patchFor('components/.GIT/other.tsx')],
    ['an added file', patchFor().replace(`--- a/${eligible}`, '--- /dev/null')],
    ['a removed file', patchFor().replace(`+++ b/${eligible}`, '+++ /dev/null')],
    ['a renamed file', patchFor().replace('index ', 'rename from example\nrename to next\nindex ')],
    ['a mode change', patchFor().replace('index ', 'old mode 100644\nnew mode 100755\nindex ')],
    ['a symlink change', patchFor().replace('100644', '120000')],
    ['a submodule change', patchFor().replace('100644', '160000')],
    ['a binary patch', `diff --git a/${eligible} b/${eligible}\nGIT binary patch\nliteral 1024\n`],
    ['repeated file sections', patchFor() + patchFor()],
    ['an incomplete hunk', patchFor().replace('@@ -1 +1 @@', '@@ -1 +1,2 @@')],
    ['a non-UTF-8 payload', Buffer.concat([Buffer.from(patchFor()), Buffer.from([0xff])])],
    ['a NUL in the source text', patchFor().replace('+new', '+invalid\0value')],
  ]
  for (const [label, patch] of examples) {
    assert.throws(() => validatePatch({ patch, files: [eligible, 'components/../other.tsx',
      'components//other.tsx', 'components/.GIT/other.tsx'] }), Error, label)
  }
})

function temporaryRepo(t) {
  const temp = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'stoquify-ship-patch-'))
  t.after(() => {
    const fixture = fs.realpathSync(root)
    assert.equal(path.dirname(fixture), temp)
    assert.match(path.basename(fixture), /^stoquify-ship-patch-/)
    fs.rmSync(fixture, { recursive: true, force: true })
  })

  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null'
  Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice, GIT_ATTR_NOSYSTEM: '1' })
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Stoquify Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
  { cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  git('init', '--quiet', '--template=')
  const filePath = path.join(root, eligible)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, 'old\n')
  fs.writeFileSync(path.join(root, 'outside.txt'), 'out of scope\n')
  git('add', '--', eligible, 'outside.txt')
  git('commit', '--quiet', '-m', 'Fixture base')
  const head = git('rev-parse', '--verify', 'HEAD').trim()

  fs.writeFileSync(filePath, 'new\n')
  const patch = git('diff', '--no-ext-diff', '--no-color', '--', eligible)
  fs.writeFileSync(filePath, 'old\n')
  return { root, git, filePath, head, patch }
}

test('applies a real Git patch in a sparse detached checkout and stages only its path', t => {
  const { root, git, filePath, head, patch } = temporaryRepo(t)
  git('sparse-checkout', 'set', '--no-cone', `/${eligible}`)
  git('checkout', '--quiet', '--detach', head)

  assert.deepEqual(applyPatch({ repoRoot: root, patch, files: [eligible], expectedHead: head }), [eligible])
  assert.equal(git('rev-parse', 'HEAD').trim(), head)
  assert.equal(git('diff', '--cached', '--name-status').trim(), `M\t${eligible}`)
  assert.equal(git('diff', '--name-only'), '')
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'new\n')
  assert.equal(fs.existsSync(path.join(root, 'outside.txt')), false)
})

test('refuses attached, stale, dirty, and inapplicable revisions before staging', t => {
  const { root, git, filePath, head, patch } = temporaryRepo(t)
  const request = { repoRoot: root, patch, files: [eligible], expectedHead: head }

  assert.throws(() => applyPatch(request), /detached checkout/)
  git('checkout', '--quiet', '--detach', head)
  assert.throws(() => applyPatch({ ...request, expectedHead: 'f'.repeat(head.length) }), /expected head/)

  const unrelated = path.join(root, 'unrelated.txt')
  fs.writeFileSync(unrelated, 'user change\n')
  assert.throws(() => applyPatch(request), /clean checkout/)
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'user change\n')
  fs.unlinkSync(unrelated)

  assert.throws(() => applyPatch({ ...request, patch: patch.replace('-old', '-different') }), /Git apply failed/)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'old\n')
})
