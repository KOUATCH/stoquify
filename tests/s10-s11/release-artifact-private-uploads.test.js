const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { prepare, verify, filesUnder, siteRuntime } = require('../../scripts/release-artifact.cjs');

// Filesystem fixtures only: injected build/source identity, no Next/env/DB imports.
let base, root, destination;
const sourceIdentity = () => [{ path: 'app/page.tsx', sha256: 'a'.repeat(64) }];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sentinel = Buffer.from('private-legacy-image-sentinel');
function write(file, bytes = sentinel) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), bytes);
}
function output() {
  for (const [file, bytes] of Object.entries({
    '.next/BUILD_ID': 'fixture-build', '.next/standalone/server.js': 'server',
    '.next/static/fixture-build/app.js': 'client', 'public/favicon.ico': 'icon',
    '.next/standalone/node_modules/next/package.json': '{}',
    '.next/standalone/node_modules/react/package.json': '{}',
    '.next/standalone/node_modules/react-dom/package.json': '{}',
  })) write(file, bytes);
}
const seal = setup => { setup?.(); return prepare(root, destination, { sourceIdentity, env: {}, runScript: async () => output() }); };
const check = result => verify(root, destination, result.sha256, { sourceIdentity });
function reseal(change) {
  const file = path.join(destination, 'artifact.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(manifest);
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(file, bytes);
  return { sha256: digest(bytes) };
}
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'p04-r02-packing-'));
  root = path.join(base, 'source'); destination = path.join(base, 'artifact');
  fs.mkdirSync(root);
});
afterEach(() => {
  if (path.dirname(path.resolve(base)) !== path.resolve(os.tmpdir()) || !path.basename(base).startsWith('p04-r02-packing-')) throw new Error('Unexpected fixture root');
  fs.rmSync(base, { recursive: true, force: true });
});

function localBuild() {
  output();
  write('.next/static/fixture-build/_ssgManifest.js', 'test');
  write('.next/standalone/.next-phase9-pilot/BUILD_ID', 'fixture-build');
  write('.next/standalone/.next-phase9-pilot/server/app-paths-manifest.json', '{}');
  fs.renameSync(path.join(root, '.next'), path.join(root, '.next-phase9-pilot'));
  return path.join(root, '.next-phase9-pilot', 'site-preview');
}

test('local preview uses release exclusions, verifies every byte and cannot authorize promotion', () => {
  const alias = privateAliasFixture();
  const dir = localBuild();
  const result = siteRuntime(root);
  expect(result.liveRelease).toBe('HOLD');
  expect(siteRuntime(root, result.sha256)).toEqual(result);
  expect(() => siteRuntime(root)).toThrow('new');
  expect(() => siteRuntime(root, '0'.repeat(64))).toThrow('digest mismatch');
  expect(() => verify(root, dir, result.sha256, { sourceIdentity })).toThrow();
  expect(fs.existsSync(path.join(dir, 'artifact.json'))).toBe(false);
  expect(filesUnder(dir).some(file => file.sha256 === alias.sha256)).toBe(false);
  fs.appendFileSync(path.join(dir, 'runtime/server.js'), 'tampered');
  expect(() => siteRuntime(root, result.sha256)).toThrow('runtime changed');
});

test('preview refuses a misbound build or credential file before any copying', () => {
  const dir = localBuild();
  write('.next-phase9-pilot/standalone/.next-phase9-pilot/BUILD_ID', 'other');
  expect(() => siteRuntime(root)).toThrow('Incomplete site build');
  write('.next-phase9-pilot/standalone/.env', 'fictional');
  expect(() => siteRuntime(root)).toThrow('Secret-shaped');
  expect(fs.existsSync(dir)).toBe(false);
});

test('excludes legacy media and its paths from v3, retaining originals and ordinary public assets', async () => {
  const result = await seal(() => write('public/uploads/org_A/photo.JPG'));
  const manifest = check(result);
  expect(manifest.version).toBe(3);
  expect(JSON.stringify(manifest)).not.toMatch(/org_A|photo\.JPG|legacyUploads|\.private/);
  expect(manifest.files.some(file => file.sha256 === digest(sentinel))).toBe(false);
  expect(fs.readFileSync(path.join(root, 'public/uploads/org_A/photo.JPG'))).toEqual(sentinel);
  expect(fs.existsSync(path.join(destination, 'runtime/public/uploads'))).toBe(false);
  expect(fs.existsSync(path.join(destination, 'runtime/.private'))).toBe(false);
  expect(fs.readFileSync(path.join(destination, 'runtime/public/favicon.ico'), 'utf8')).toBe('icon');
});

test('excludes matching legacy copies from public and traced standalone paths regardless of case', async () => {
  const result = await seal(() => {
    write('public/UPLOADS/org_A/photo.png');
    write('.next/standalone/Public/Uploads/org_A/photo.png');
    write('.next/standalone/nested/project/public/uploads/org_A/photo.png');
    write('.next/standalone/.private/uploads/org_A/photo.png');
  });
  const manifest = check(result);
  expect(manifest.files.filter(file => file.path.toLowerCase().includes('/uploads/'))).toEqual([]);
  expect(manifest.files.some(file => file.sha256 === digest(sentinel))).toBe(false);
});

test.each(['changed-bytes', 'orphan', 'case-alias'])('refuses %s traced legacy duplicates before writing the artifact', async mode => {
  await expect(seal(() => {
    if (mode !== 'orphan') write('public/uploads/org_A/photo.png');
    write(`.next/standalone/public/uploads/${mode === 'case-alias' ? 'org_a' : 'org_A'}/photo.png`, mode === 'changed-bytes' ? 'different-private-bytes' : sentinel);
  })).rejects.toThrow(/legacy upload/);
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['org_A/deeper/photo.png', 'org_A/photo.svg', 'org_A/a..png'])('refuses unsupported upload layout %s', async relative => {
  await expect(seal(() => write(`public/uploads/${relative}`))).rejects.toThrow('Unsupported legacy upload path');
  expect(fs.existsSync(destination)).toBe(false);
});

test('rejects cross-source case conflicts for ordinary public paths', async () => {
  await expect(seal(() => write('.next/standalone/Public/logo.png', 'ordinary'))).rejects.toThrow('Ambiguous artifact path case');
  expect(fs.existsSync(destination)).toBe(false);
});

test('source ancestor junction is rejected instead of following it into traced output', async () => {
  const linked = path.join(base, 'linked-output'); fs.mkdirSync(linked);
  fs.symlinkSync(linked, path.join(root, '.next'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(seal()).rejects.toThrow('Artifact links');
  expect(fs.existsSync(destination)).toBe(false);
});

test('destination ancestor junction is rejected before invoking the build', async () => {
  const actual = path.join(base, 'actual'); fs.mkdirSync(actual);
  const linked = path.join(base, 'linked');
  fs.symlinkSync(actual, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const runScript = jest.fn();
  await expect(prepare(root, path.join(linked, 'artifact'), { sourceIdentity, env: {}, runScript })).rejects.toThrow('Artifact links');
  expect(runScript).not.toHaveBeenCalled();
});

test('upload directory junction is rejected and source target remains unchanged', async () => {
  const actual = path.join(base, 'outside-org'); fs.mkdirSync(actual); fs.writeFileSync(path.join(actual, 'photo.png'), sentinel);
  await expect(seal(() => {
    fs.mkdirSync(path.join(root, 'public/uploads'), { recursive: true });
    fs.symlinkSync(actual, path.join(root, 'public/uploads/org_A'), process.platform === 'win32' ? 'junction' : 'dir');
  })).rejects.toThrow('Artifact links');
  expect(fs.readFileSync(path.join(actual, 'photo.png'))).toEqual(sentinel);
});

test.each(['runtime/public/uploads/org_A/photo.png', 'runtime/Public/UPLOADS/org_A/photo.png', 'runtime/nested/project/public/uploads/org_A/photo.png'])('verification rejects newly sealed public legacy bytes at %s', async relative => {
  await seal(() => write('public/uploads/org_A/photo.png'));
  const target = path.join(destination, relative); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, sentinel);
  const changed = reseal(manifest => { manifest.files.push({ path: relative, sha256: digest(sentinel) }); });
  expect(() => check(changed)).toThrow(/Public legacy|Ambiguous artifact path case/);
});

test.each(['missing', 'changed', 'mapping', 'downgrade'])('verification refuses a %s media exclusion proof even when resealed', async mode => {
  await seal(() => write('public/uploads/org_A/photo.png'));
  const changed = reseal(manifest => {
    if (mode === 'missing') delete manifest.excludedUploadsSha256;
    if (mode === 'changed') manifest.excludedUploadsSha256 = 'b'.repeat(64);
    if (mode === 'mapping') manifest.legacyUploads = [{ source: '../outside/photo.png' }];
    if (mode === 'downgrade') manifest.version = 2;
  });
  expect(() => check(changed)).toThrow(/mapping|legacy upload/i);
});

test('ignored original-source byte drift invalidates the independent legacy mapping', async () => {
  const result = await seal(() => write('public/uploads/org_A/photo.png'));
  write('public/uploads/org_A/photo.png', 'changed-after-seal');
  expect(() => check(result)).toThrow('Legacy upload source/mapping mismatch');
});

test.each(['changed', 'added', 'removed'])('refuses ignored legacy source %s during the injected build', async mode => {
  write('public/uploads/org_A/photo.png');
  await expect(prepare(root, destination, { sourceIdentity, env: {}, runScript: async () => {
    output();
    if (mode === 'changed') write('public/uploads/org_A/photo.png', 'changed-during-build');
    if (mode === 'added') write('public/uploads/org_A/extra.png');
    if (mode === 'removed') fs.unlinkSync(path.join(root, 'public/uploads/org_A/photo.png'));
  } })).rejects.toThrow('Legacy upload sources changed during build');
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['public/images/renamed.png', '.next/standalone/public/images/renamed.png', '.next/static/cache/renamed.png'])('refuses known private bytes copied under unrelated path %s', async relative => {
  await expect(seal(() => { write('public/uploads/org_A/photo.png'); write(relative); })).rejects.toThrow('Legacy upload bytes outside private mapping');
  expect(fs.existsSync(destination)).toBe(false);
});

test('verification refuses a renamed known-private copy even with an updated file inventory and digest', async () => {
  await seal(() => write('public/uploads/org_A/photo.png'));
  const target = path.join(destination, 'runtime/public/renamed.png'); fs.writeFileSync(target, sentinel);
  const changed = reseal(manifest => { manifest.files = filesUnder(destination).filter(file => file.path !== 'artifact.json'); });
  expect(() => check(changed)).toThrow('Legacy upload bytes outside private mapping');
});

test.each(['runtime/.private/uploads/org_A/photo.png', 'runtime/nested/.PRIVATE/invoice.pdf'])('verification rejects private files reintroduced at %s even after resealing', async relative => {
  await seal(() => write('public/uploads/org_A/photo.png'));
  const target = path.join(destination, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, sentinel);
  const changed = reseal(manifest => { manifest.files = filesUnder(destination).filter(file => file.path !== 'artifact.json'); });
  expect(() => check(changed)).toThrow('Private files are forbidden');
});

test('historical v1 is accepted only without any legacy uploads', async () => {
  await seal();
  const old = reseal(manifest => { manifest.version = 1; delete manifest.legacyUploads; });
  expect(check(old).version).toBe(1);
  write('public/uploads/org_A/photo.png');
  expect(() => check(old)).toThrow('Rebuild legacy upload artifacts');
});

test('historical v1 public upload artifact is rejected even with matching sealed bytes', async () => {
  await seal(() => write('public/uploads/org_A/photo.png'));
  const target = path.join(destination, 'runtime/public/uploads/org_A/photo.png');
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, sentinel);
  const old = reseal(manifest => { manifest.version = 1; delete manifest.legacyUploads; manifest.files = filesUnder(destination).filter(file => file.path !== 'artifact.json'); });
  expect(() => check(old)).toThrow('Public legacy uploads');
});

test.each(['runtime/public/NUL.png', 'runtime/public/photo.png.', 'runtime/public/a\\b.png', 'runtime/public/../photo.png'])('rejects unsafe declared portable path %s', async relative => {
  await seal();
  const changed = reseal(manifest => { manifest.files.push({ path: relative, sha256: digest(sentinel) }); });
  expect(() => check(changed)).toThrow('Unsafe artifact path');
});


function privateAliasFixture() {
  const alias = { source: 'public/images/approved.png', uploadSource: 'public/uploads/org_A/photo.png', sha256: digest(sentinel) };
  write(alias.source); write(alias.uploadSource);
  write('config/private-upload-aliases.json', JSON.stringify([alias]));
  return alias;
}

test('excludes approved aliases and their traced copies, including tracked source paths', async () => {
  const alias = privateAliasFixture();
  write('.next/standalone/public/images/approved.png');
  write('.next/standalone/nested/project/public/images/approved.png');
  const identity = () => [...sourceIdentity(), { path: alias.source, sha256: alias.sha256 }];
  const result = await prepare(root, destination, { sourceIdentity: identity, env: {}, runScript: async () => output() });
  const manifest = verify(root, destination, result.sha256, { sourceIdentity: identity });
  expect(JSON.stringify(manifest)).not.toContain(alias.source);
  expect(JSON.stringify(manifest)).not.toContain(alias.sha256);
  expect(manifest.files.filter(file => file.sha256 === digest(sentinel))).toEqual([]);
  expect(fs.readFileSync(path.join(root, alias.source))).toEqual(sentinel);
  expect(fs.readFileSync(path.join(root, alias.uploadSource))).toEqual(sentinel);
  expect(fs.existsSync(path.join(destination, 'runtime/.private'))).toBe(false);
});

test('a clean checkout without ignored originals still excludes tracked private aliases', async () => {
  const alias = privateAliasFixture();
  fs.unlinkSync(path.join(root, alias.uploadSource));
  const manifest = check(await seal());
  expect(manifest.files.some(file => file.sha256 === digest(sentinel))).toBe(false);
});

test.each(['wrong-hash', 'missing-source', 'source-case', 'upload-case', 'duplicate', 'unsafe', 'upload-overlap', 'extra-key'])('refuses private alias policy %s before invoking build', async mode => {
  const alias = privateAliasFixture();
  const policy = [alias];
  if (mode === 'wrong-hash') alias.sha256 = 'b'.repeat(64);
  if (mode === 'missing-source') fs.unlinkSync(path.join(root, alias.source));
  if (mode === 'source-case') alias.source = 'public/images/Approved.png';
  if (mode === 'upload-case') alias.uploadSource = 'public/uploads/org_a/photo.png';
  if (mode === 'duplicate') policy.push({ ...alias });
  if (mode === 'unsafe') alias.source = 'public/images/../approved.png';
  if (mode === 'upload-overlap') alias.source = alias.uploadSource;
  if (mode === 'extra-key') alias.public = true;
  write('config/private-upload-aliases.json', JSON.stringify(policy));
  const runScript = jest.fn();
  await expect(prepare(root, destination, { sourceIdentity, env: {}, runScript })).rejects.toThrow(/alias|Duplicate artifact|Unsafe artifact/);
  expect(runScript).not.toHaveBeenCalled();
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['changed-bytes', 'case-variant'])('refuses approved alias traced %s before artifact creation', async mode => {
  privateAliasFixture();
  write(mode === 'case-variant' ? '.next/standalone/public/images/Approved.png' : '.next/standalone/public/images/approved.png', mode === 'changed-bytes' ? 'changed' : sentinel);
  await expect(seal()).rejects.toThrow('Private upload alias duplicate/path mismatch');
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['public/images/unapproved.png', '.next/standalone/public/images/unapproved.png'])('approved aliases do not authorize another byte copy at %s', async relative => {
  privateAliasFixture(); write(relative);
  await expect(seal()).rejects.toThrow('Legacy upload bytes outside private mapping');
  expect(fs.existsSync(destination)).toBe(false);
});

test('refuses alias policy additions during an injected build even with unchanged injected source identity', async () => {
  const alias = privateAliasFixture();
  await expect(prepare(root, destination, { sourceIdentity, env: {}, runScript: async () => {
    output(); write('public/images/second.png');
    write('config/private-upload-aliases.json', JSON.stringify([alias, { ...alias, source: 'public/images/second.png' }]));
  } })).rejects.toThrow('Private upload alias policy changed during build');
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['source', 'upload'])('refuses private alias %s byte drift during the injected build', async mode => {
  const alias = privateAliasFixture();
  await expect(prepare(root, destination, { sourceIdentity, env: {}, runScript: async () => {
    output(); write(mode === 'source' ? alias.source : alias.uploadSource, 'changed-during-build');
  } })).rejects.toThrow('Private upload alias source/hash mismatch');
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['missing', 'hash', 'mapping'])('verification refuses alias policy %s with a refreshed manifest digest', async mode => {
  privateAliasFixture(); await seal();
  const changed = reseal(manifest => {
    if (mode === 'missing') delete manifest.aliasPolicySha256;
    if (mode === 'hash') manifest.aliasPolicySha256 = 'b'.repeat(64);
    if (mode === 'mapping') manifest.privateUploadAliases = [];
  });
  expect(() => check(changed)).toThrow(/Private upload alias|Private mappings/);
});

test.each(['.ENV.production', '.env.local', 'signing.P12', 'backup.dump', '.npmrc', '.private/report.pdf'])('refuses sensitive input %s before creating a destination', async relative => {
  await expect(seal(() => write('.next/standalone/' + relative))).rejects.toThrow(/Secret-shaped|Private directory/);
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['.env', '.env.local', '.private/uploads/org_A/document.png', '.private/evidence/receipt.pdf'])('refuses a renamed whole-file copy of %s', async original => {
  await expect(seal(() => { write(original); write('.next/static/cache/image.png'); })).rejects.toThrow(/outside private mapping/);
  expect(fs.existsSync(destination)).toBe(false);
});

test.each(['runtime/public/images/approved.png', 'runtime/nested/project/public/images/approved.png', 'runtime/public/images/Approved.png'])('verification forbids private alias public path %s even with changed bytes and refreshed inventory/digest', async relative => {
  privateAliasFixture(); await seal();
  const file = path.join(destination, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'different-from-private-hash');
  const changed = reseal(manifest => { manifest.files = filesUnder(destination).filter(file => file.path !== 'artifact.json'); });
  expect(() => check(changed)).toThrow('Public private-upload aliases are forbidden in artifacts');
});

test.each(['source-changed', 'policy-removed'])('verification refuses private alias source policy drift: %s', async mode => {
  const alias = privateAliasFixture(), result = await seal();
  if (mode === 'source-changed') write(alias.source, 'changed-after-seal');
  else fs.unlinkSync(path.join(root, 'config/private-upload-aliases.json'));
  expect(() => check(result)).toThrow(/Private upload alias/);
});

test('private alias policy junction is refused before reading it or invoking build', async () => {
  const actual = path.join(base, 'outside-policy'); fs.mkdirSync(actual);
  fs.writeFileSync(path.join(actual, 'private-upload-aliases.json'), '[]');
  fs.symlinkSync(actual, path.join(root, 'config'), process.platform === 'win32' ? 'junction' : 'dir');
  const runScript = jest.fn();
  await expect(prepare(root, destination, { sourceIdentity, env: {}, runScript })).rejects.toThrow('Artifact links');
  expect(runScript).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(actual, 'private-upload-aliases.json'), 'utf8')).toBe('[]');
});


test.each(['matching-private-hash', 'different-bytes'])('refuses a classified alias path in static output before sealing: %s', async mode => {
  privateAliasFixture();
  write('.next/static/cache/public/images/approved.png', mode === 'different-bytes' ? 'different-bytes' : sentinel);
  await expect(seal()).rejects.toThrow('Private upload alias outside approved input path');
  expect(fs.existsSync(destination)).toBe(false);
});
