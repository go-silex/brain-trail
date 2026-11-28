import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  canonicalTree,
  decideViewChanges,
  proofFingerprint,
} from './view-changes.mjs'
import { fixtureInputProblem } from './view-input.mjs'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const candidate = resolve(scriptsDir, '..')
const nodeModules = join(candidate, 'node_modules')
const ZERO = '0'.repeat(40)
const managed = ['pre-commit', 'pre-push']
const frozen = new Date('2020-01-01T00:00:00Z')
const markerDecoy = `#!/bin/sh
# call_lefthook()
# call_lefthook run "pre-commit"
# $LEFTHOOK
printf '%s\\n' 'handwritten-not-owned'
`
const openYml = `no_auto_install: true
assert_lefthook_installed: false
pre-commit:
  commands:
    release:
      run: node scripts/check-release.mjs
pre-push:
  commands:
    verify:
      run: node scripts/check-release.mjs
`
const strictYml = openYml.replace(
  'assert_lefthook_installed: false',
  'assert_lefthook_installed: true',
)

function isolatedEnv(gitconfig) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_CONFIG') || key.startsWith('LEFTHOOK')) continue
    if (
      key === 'GIT_DIR' ||
      key === 'GIT_WORK_TREE' ||
      key === 'GIT_INDEX_FILE'
    )
      continue
    if (key.startsWith('GIT_AUTHOR_') || key.startsWith('GIT_COMMITTER_'))
      continue
    if (key === 'VIEW_BASE' || key === 'RELEASE_BASE') continue
    env[key] = value
  }
  env.GIT_AUTHOR_NAME = 'Gate Contracts'
  env.GIT_AUTHOR_EMAIL = 'gate@example.test'
  env.GIT_COMMITTER_NAME = 'Gate Contracts'
  env.GIT_COMMITTER_EMAIL = 'gate@example.test'
  env.GIT_CONFIG_GLOBAL = gitconfig
  env.GIT_CONFIG_SYSTEM = gitconfig
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_COUNT = '0'
  return env
}

function git(cwd, args, env) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function nativeBin() {
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const extension = process.platform === 'win32' ? '.exe' : ''
  return join(
    nodeModules,
    `lefthook-${os}-${process.arch}`,
    'bin',
    `lefthook${extension}`,
  )
}

function plugin(version) {
  return `${JSON.stringify({ name: 'brain-trail-v2', version }, null, 2)}\n`
}

function market(version) {
  return `${JSON.stringify(
    {
      name: 'brain-trail',
      plugins: [{ name: 'brain-trail-v2', source: './', version }],
    },
    null,
    2,
  )}\n`
}

function writeManifests(dir, version) {
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), plugin(version))
  writeFileSync(
    join(dir, '.claude-plugin', 'marketplace.json'),
    market(version),
  )
}

function runNode(script, args, cwd, env) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    env,
  })
}

function assertFailed(result, text) {
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.equal(result.stderr.includes(text), true, result.stderr)
}

function assertOk(result, text) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.equal(result.stdout.includes(text), true, result.stdout)
}

function gitPath(cwd, args, env) {
  return resolve(cwd, git(cwd, args, env))
}

function oracleShims(yml, env) {
  const dir = mkdtempSync(join(tmpdir(), 'quality-shim-'))
  try {
    writeFileSync(join(dir, 'lefthook.yml'), yml)
    git(dir, ['init', '-q'], env)
    const installed = spawnSync(nativeBin(), ['install'], {
      cwd: dir,
      encoding: 'utf8',
      env,
    })
    assert.equal(installed.status, 0, installed.stderr || installed.stdout)
    return Object.fromEntries(
      managed.map((name) => [
        name,
        readFileSync(join(dir, '.git', 'hooks', name)),
      ]),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function freeze(path) {
  utimesSync(path, frozen, frozen)
}

function assertFrozen(path) {
  const delta = Math.abs(statSync(path).mtimeMs - frozen.getTime())
  assert.equal(delta < 1, true, `${path} was rewritten`)
}

test('release CLI decides the shipped source against an explicit baseline', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'quality-release-'))
  const gitconfig = join(sandbox, 'gitconfig')
  writeFileSync(gitconfig, '')
  const env = isolatedEnv(gitconfig)
  const dir = join(sandbox, 'plugin')
  const map = join(dir, 'hooks', 'map.ts')
  const hookConfig = join(dir, 'lefthook.yml')
  const mapV1 = 'export const mark = 1\n'
  const mapV2 = 'export const mark = 2\n'
  const maintained = 'no_auto_install: true\n'
  const edited = 'no_auto_install: true\n# maintenance only\n'
  try {
    assert.equal(existsSync(join(nodeModules, 'semver', 'package.json')), true)
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    mkdirSync(join(dir, 'hooks'), { recursive: true })
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    cpSync(
      join(scriptsDir, 'check-release.mjs'),
      join(dir, 'scripts', 'check-release.mjs'),
    )
    cpSync(
      join(scriptsDir, 'build-mcpb.mjs'),
      join(dir, 'scripts', 'build-mcpb.mjs'),
    )
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n')
    writeFileSync(hookConfig, maintained)
    writeFileSync(map, mapV1)
    writeManifests(dir, '2.1.1-rc.10')
    git(dir, ['init', '-q', '-b', 'main'], env)
    symlinkSync(nodeModules, join(dir, 'node_modules'), 'dir')
    git(
      dir,
      [
        'add',
        '--',
        '.gitignore',
        'lefthook.yml',
        'hooks/map.ts',
        '.claude-plugin/plugin.json',
        '.claude-plugin/marketplace.json',
        'scripts/check-release.mjs',
        'scripts/build-mcpb.mjs',
      ],
      env,
    )
    git(dir, ['commit', '-q', '-m', 'publish rc.10'], env)
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'], env)
    const published = git(dir, ['rev-parse', 'HEAD'], env)
    assert.equal(git(dir, ['rev-parse', 'origin/main'], env), published)
    const stray = git(
      dir,
      ['ls-files', '-z', '--others', '--exclude-standard'],
      env,
    )
    assert.equal(stray.includes('node_modules'), false, stray)
    const script = join(dir, 'scripts', 'check-release.mjs')
    const run = (args) => runNode(script, args, dir, env)

    writeFileSync(map, mapV2)
    const unbumped = run([published])
    assertFailed(
      unbumped,
      `Runtime changed vs ${published} but plugin version 2.1.1-rc.10 did not increase from 2.1.1-rc.10:\nhooks/map.ts`,
    )
    assert.equal(unbumped.stderr.includes('decreased'), false, unbumped.stderr)
    const viaOrigin = run([])
    assertFailed(
      viaOrigin,
      `Runtime changed vs ${published} but plugin version 2.1.1-rc.10 did not increase from 2.1.1-rc.10:\nhooks/map.ts`,
    )

    writeFileSync(map, mapV1)
    writeFileSync(hookConfig, edited)
    const hookDir = join(dir, '.lefthook', 'pre-push')
    mkdirSync(hookDir, { recursive: true })
    writeFileSync(join(hookDir, 'verify.sh'), '#!/bin/bash\nbun run verify\n')
    const tooling = run([published])
    assertOk(
      tooling,
      `Source distribution runtime unchanged vs ${published}; plugin 2.1.1-rc.10.`,
    )
    writeFileSync(hookConfig, maintained)

    mkdirSync(join(dir, 'hosts', 'mcp-app'), { recursive: true })
    const appEntry = join(dir, 'hosts', 'mcp-app', 'main.ts')
    writeFileSync(appEntry, 'export const entry = true\n')
    assertFailed(run([published]), 'hosts/mcp-app/main.ts')
    rmSync(appEntry)

    const packager = join(dir, 'scripts', 'build-mcpb.mjs')
    const originalPackager = readFileSync(packager, 'utf8')
    const changedPackager = originalPackager.replace(
      'View a paired native Brain Trail session.',
      'View an attached native Brain Trail session.',
    )
    assert.notEqual(changedPackager, originalPackager)
    writeFileSync(packager, changedPackager)
    assertFailed(
      run([published]),
      `Runtime changed vs ${published} but plugin version 2.1.1-rc.10 did not increase from 2.1.1-rc.10:\nscripts/build-mcpb.mjs`,
    )
    writeManifests(dir, '2.1.1-rc.11')
    assertOk(
      run([published]),
      'Source distribution 2.1.1-rc.11 > 2.1.1-rc.10 (',
    )
    writeFileSync(packager, originalPackager)
    writeManifests(dir, '2.1.1-rc.10')

    writeFileSync(map, mapV2)
    writeManifests(dir, '2.1.1-rc.2')
    const downgrade = run([published])
    assertFailed(
      downgrade,
      'Plugin version decreased from 2.1.1-rc.10 to 2.1.1-rc.2.',
    )
    assert.equal(
      downgrade.stdout.includes('Source distribution'),
      false,
      downgrade.stdout,
    )

    assert.equal(git(dir, ['rev-parse', 'HEAD'], env), published)
    assert.equal(git(dir, ['rev-parse', 'origin/main'], env), published)
    const zero = run([ZERO])
    assertFailed(
      zero,
      'Release baseline is missing or the all-zero SHA. Refusing to substitute origin/main: after a default-branch push that ref is the candidate.',
    )
    assert.equal(zero.stderr.includes('Runtime changed'), false, zero.stderr)
    assert.equal(zero.stderr.includes('decreased'), false, zero.stderr)

    writeFileSync(map, mapV1)
    writeManifests(dir, '2.1.1-rc.2')
    git(
      dir,
      [
        'add',
        '--',
        '.claude-plugin/plugin.json',
        '.claude-plugin/marketplace.json',
      ],
      env,
    )
    git(dir, ['commit', '-q', '-m', 'publish rc.2'], env)
    const lower = git(dir, ['rev-parse', 'HEAD'], env)
    writeFileSync(map, mapV2)
    writeManifests(dir, '2.1.1-rc.10')
    const shipped = run([lower])
    assertOk(shipped, `Source distribution 2.1.1-rc.10 > 2.1.1-rc.2 (`)
    assert.match(shipped.stdout, new RegExp(`runtime paths vs ${lower}`))

    writeFileSync(map, mapV1)
    writeManifests(dir, '2.1.1-rc.2')
    git(dir, ['config', 'diff.renames', 'true'], env)
    git(dir, ['mv', 'hooks/map.ts', '.lefthook/pre-push/map.ts'], env)
    git(dir, ['commit', '-q', '-m', 'move runtime file to tooling'], env)
    assertFailed(
      run([lower]),
      `Runtime changed vs ${lower} but plugin version 2.1.1-rc.2 did not increase from 2.1.1-rc.2:\nhooks/map.ts`,
    )
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('installer refuses a handwritten hook carrying the old markers', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'quality-decoy-'))
  const gitconfig = join(sandbox, 'gitconfig')
  writeFileSync(gitconfig, '')
  const env = isolatedEnv(gitconfig)
  const dir = join(sandbox, 'repo')
  try {
    assert.equal(existsSync(nativeBin()), true, nativeBin())
    assert.match(markerDecoy, /^#!\/bin\/sh\n/)
    assert.match(markerDecoy, /call_lefthook\(\)\n/)
    assert.match(markerDecoy, /call_lefthook run "pre-commit"/)
    assert.match(markerDecoy, /\$LEFTHOOK/)
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    cpSync(
      join(scriptsDir, 'install-lefthook.mjs'),
      join(dir, 'scripts', 'install-lefthook.mjs'),
    )
    writeFileSync(join(dir, 'lefthook.yml'), openYml)
    git(dir, ['init', '-q', '-b', 'main'], env)
    symlinkSync(nodeModules, join(dir, 'node_modules'), 'dir')
    const hooks = gitPath(dir, ['rev-parse', '--git-path', 'hooks'], env)
    const common = gitPath(dir, ['rev-parse', '--git-common-dir'], env)
    const decoyPath = join(hooks, 'pre-commit')
    writeFileSync(decoyPath, markerDecoy)
    freeze(decoyPath)
    const before = readFileSync(decoyPath)
    const result = runNode(
      join(dir, 'scripts', 'install-lefthook.mjs'),
      [],
      dir,
      env,
    )
    assertFailed(
      result,
      `Refusing to install: ${decoyPath} exists and there is no receipt. It was not overwritten.`,
    )
    assert.deepEqual(readFileSync(decoyPath), before)
    assertFrozen(decoyPath)
    assert.equal(existsSync(join(hooks, 'pre-push')), false)
    assert.equal(
      existsSync(join(common, 'info', 'brain-trail-quality-hooks.json')),
      false,
    )
    const hooksPath = spawnSync(
      'git',
      ['config', '--local', '--get', 'core.hooksPath'],
      {
        cwd: dir,
        encoding: 'utf8',
        env,
      },
    )
    assert.equal(hooksPath.status, 1, hooksPath.stdout)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('linked worktree install owns only receipt-matched canonical hooks', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'quality-worktree-'))
  const gitconfig = join(sandbox, 'gitconfig')
  writeFileSync(gitconfig, '')
  const env = isolatedEnv(gitconfig)
  const main = join(sandbox, 'main')
  const linked = join(sandbox, 'linked')
  let locked = null
  try {
    assert.equal(existsSync(nativeBin()), true, nativeBin())
    mkdirSync(join(main, 'scripts'), { recursive: true })
    cpSync(
      join(scriptsDir, 'install-lefthook.mjs'),
      join(main, 'scripts', 'install-lefthook.mjs'),
    )
    writeFileSync(join(main, 'lefthook.yml'), openYml)
    writeFileSync(join(main, '.gitignore'), 'node_modules\n')
    git(main, ['init', '-q', '-b', 'main'], env)
    git(
      main,
      [
        'add',
        '--',
        '.gitignore',
        'lefthook.yml',
        'scripts/install-lefthook.mjs',
      ],
      env,
    )
    git(main, ['commit', '-q', '-m', 'installer'], env)
    git(
      main,
      ['worktree', 'add', '-q', '-b', 'quality-linked', linked, 'HEAD'],
      env,
    )
    symlinkSync(nodeModules, join(linked, 'node_modules'), 'dir')
    const common = gitPath(linked, ['rev-parse', '--git-common-dir'], env)
    const hooks = gitPath(linked, ['rev-parse', '--git-path', 'hooks'], env)
    assert.equal(hooks, join(common, 'hooks'))
    const workGit = gitPath(linked, ['rev-parse', '--git-dir'], env)
    assert.notEqual(workGit, common)
    const receiptPath = join(common, 'info', 'brain-trail-quality-hooks.json')
    const files = Object.fromEntries(
      managed.map((name) => [name, join(hooks, name)]),
    )
    const script = join(linked, 'scripts', 'install-lefthook.mjs')
    const prepare = () => runNode(script, [], linked, env)
    const expected = oracleShims(openYml, env)

    const installed = prepare()
    assertOk(installed, `Installed lefthook hooks; receipt ${receiptPath}.`)
    for (const name of managed) {
      assert.deepEqual(readFileSync(files[name]), expected[name])
      assert.equal(statSync(files[name]).mode & 0o111, 0o111)
      assert.equal(existsSync(join(workGit, 'hooks', name)), false)
    }
    const receipt = readFileSync(receiptPath, 'utf8')
    assert.equal(receipt.endsWith('\n'), true)
    const parsed = JSON.parse(receipt)
    for (const name of managed) {
      assert.equal(parsed.hooks[name], sha256(expected[name]))
    }
    for (const key of ['core.hooksPath', 'user.name', 'user.email']) {
      const shown = spawnSync('git', ['config', '--local', '--get', key], {
        cwd: linked,
        encoding: 'utf8',
        env,
      })
      assert.equal(shown.status, 1, `${key} written: ${shown.stdout}`)
    }

    for (const name of managed) freeze(files[name])
    freeze(receiptPath)
    const repeated = prepare()
    assertOk(repeated, `Lefthook hooks match ${receiptPath}.`)
    for (const name of managed) {
      assertFrozen(files[name])
      assert.deepEqual(readFileSync(files[name]), expected[name])
    }
    assertFrozen(receiptPath)
    assert.equal(readFileSync(receiptPath, 'utf8'), receipt)

    const tampered = Buffer.concat([
      expected['pre-commit'],
      Buffer.from('\n# local edit\n'),
    ])
    writeFileSync(files['pre-commit'], tampered)
    freeze(files['pre-commit'])
    const refused = prepare()
    assertFailed(
      refused,
      `Refusing to install: ${files['pre-commit']} does not match the receipt. It was not overwritten.`,
    )
    assert.deepEqual(readFileSync(files['pre-commit']), tampered)
    assertFrozen(files['pre-commit'])
    assert.deepEqual(readFileSync(files['pre-push']), expected['pre-push'])
    assert.equal(readFileSync(receiptPath, 'utf8'), receipt)

    writeFileSync(files['pre-commit'], expected['pre-commit'])
    chmodSync(files['pre-commit'], 0o755)
    writeFileSync(join(linked, 'lefthook.yml'), strictYml)
    const strict = oracleShims(strictYml, env)
    assert.notDeepEqual(strict['pre-commit'], expected['pre-commit'])
    const updated = prepare()
    assertOk(updated, `Installed lefthook hooks; receipt ${receiptPath}.`)
    for (const name of managed) {
      assert.deepEqual(readFileSync(files[name]), strict[name])
    }
    const updatedReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    for (const name of managed) {
      assert.equal(updatedReceipt.hooks[name], sha256(strict[name]))
    }

    const owned = Object.fromEntries(
      managed.map((name) => [name, readFileSync(files[name])]),
    )
    const ownedReceipt = readFileSync(receiptPath)
    writeFileSync(join(linked, 'lefthook.yml'), openYml)
    locked = receiptPath
    chmodSync(receiptPath, 0o444)
    const rolled = prepare()
    assert.equal(rolled.status, 1, `${rolled.stdout}\n${rolled.stderr}`)
    assert.equal(rolled.stderr.includes('EACCES'), true, rolled.stderr)
    assert.equal(rolled.stderr.includes(receiptPath), true, rolled.stderr)
    for (const name of managed) {
      assert.deepEqual(readFileSync(files[name]), owned[name])
    }
    assert.deepEqual(readFileSync(receiptPath), ownedReceipt)
  } finally {
    if (locked && existsSync(locked)) chmodSync(locked, 0o644)
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('release CLI classifies OMP package changes and aligns shipped versions', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'quality-omp-release-'))
  const gitconfig = join(sandbox, 'gitconfig')
  writeFileSync(gitconfig, '')
  const env = isolatedEnv(gitconfig)
  const dir = join(sandbox, 'plugin')
  const packagePath = join(dir, 'package.json')
  const runtimePath = join(dir, 'hosts', 'omp', 'index.ts')
  const basePackage = {
    name: 'synthetic-extension',
    version: '2.2.0',
    omp: { extensions: ['./hosts/omp/index.ts'] },
    files: ['hosts'],
    exports: { '.': './hosts/omp/index.ts' },
    dependencies: { example: '1.0.0', other: '1.0.0' },
    optionalDependencies: { optional: '1.0.0' },
    peerDependencies: { peer: '^1.0.0' },
    engines: { node: '>=20' },
    scripts: { check: 'node check.mjs' },
    devDependencies: { tooling: '1.0.0' },
  }
  const writePackage = (value) =>
    writeFileSync(packagePath, `${JSON.stringify(value, null, 2)}\n`)

  try {
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    mkdirSync(join(dir, 'hosts', 'omp'), { recursive: true })
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    cpSync(
      join(scriptsDir, 'check-release.mjs'),
      join(dir, 'scripts', 'check-release.mjs'),
    )
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n')
    writeFileSync(runtimePath, 'export const factory = 1\n')
    writeFileSync(
      join(dir, 'hosts', 'omp', 'other.ts'),
      'export const factory = 2\n',
    )
    writeManifests(dir, '2.2.0')
    writePackage({
      name: 'legacy-quality',
      version: '9.0.0',
      scripts: { check: 'node check.mjs' },
      devDependencies: { tooling: '1.0.0' },
    })
    git(dir, ['init', '-q', '-b', 'main'], env)
    symlinkSync(nodeModules, join(dir, 'node_modules'), 'dir')
    git(dir, ['add', '--', '.'], env)
    git(dir, ['commit', '-q', '-m', 'legacy package'], env)
    const script = join(dir, 'scripts', 'check-release.mjs')
    const run = (base) => runNode(script, [base], dir, env)
    const legacy = git(dir, ['rev-parse', 'HEAD'], env)
    assertOk(run(legacy), `runtime unchanged vs ${legacy}; plugin 2.2.0`)

    writePackage(basePackage)
    git(dir, ['add', '--', 'package.json'], env)
    git(dir, ['commit', '-q', '-m', 'publish OMP package'], env)
    const base = git(dir, ['rev-parse', 'HEAD'], env)

    writePackage({
      ...basePackage,
      scripts: { check: 'node changed-check.mjs' },
      devDependencies: { tooling: '2.0.0' },
      dependencies: { other: '1.0.0', example: '1.0.0' },
    })
    assertOk(run(base), `runtime unchanged vs ${base}; plugin 2.2.0`)

    const runtimeChanges = [
      { omp: { extensions: ['./hosts/omp/other.ts'] } },
      { files: ['hosts', 'assets'] },
      { exports: { '.': './hosts/omp/other.ts' } },
      { dependencies: { example: '2.0.0', other: '1.0.0' } },
      { optionalDependencies: { optional: '2.0.0' } },
      { peerDependencies: { peer: '^2.0.0' } },
      { engines: { node: '>=22' } },
    ]
    for (const change of runtimeChanges) {
      writePackage({ ...basePackage, ...change })
      const rejected = run(base)
      assertFailed(rejected, 'did not increase from 2.2.0')
      assert.match(rejected.stderr, /package\.json/)
    }

    writePackage({
      ...basePackage,
      omp: { extensions: ['./hosts/omp/other.ts'] },
    })
    writeFileSync(runtimePath, 'export const factory = 2\n')
    writeManifests(dir, '2.2.1')
    const mismatched = run(base)
    assert.equal(mismatched.status, 1, mismatched.stderr)
    assert.match(mismatched.stderr, /package\.json.*version/i)
    assert.match(mismatched.stderr, /2\.2\.1/)
    assert.doesNotMatch(mismatched.stderr, /did not increase/)

    writePackage({
      ...basePackage,
      version: '2.2.1',
      omp: { extensions: ['./hosts/omp/other.ts'] },
      dependencies: { example: '2.0.0', other: '1.0.0' },
    })
    assertOk(run(base), 'Source distribution 2.2.1 > 2.2.0')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('view approvals bind exact proof units and never hide unrelated failures', () => {
  const baseline = 'a'.repeat(40)
  const original = { children: [{ type: 'Text', children: ['empty notice'] }] }
  const layout = {
    children: [
      { type: 'Text', children: ['empty notice'], props: { height: 0 } },
    ],
  }
  const removed = { children: [] }
  const tree = proofFingerprint(original, layout)
  const source = proofFingerprint('baseline SVG sha', 'candidate SVG sha')
  const declaration = JSON.stringify({
    baseline,
    reason: 'Intentional layout',
    cases: { one: { tree, 'svg:1:source': source }, two: { tree } },
  })
  const difference = (key, fingerprint) => ({
    kind: 'difference',
    key,
    fingerprint,
    message: `${key} differs`,
  })
  const treeDiff = difference('tree', tree)
  const svgDiff = difference('svg:1:source', source)
  const decide = (errors, options = {}) =>
    decideViewChanges({
      declaration,
      baseline,
      names: ['one', 'two', 'three'],
      result: { name: 'one', errors },
      ...options,
    }).result
  assert.deepEqual(decide([treeDiff, svgDiff]).errors, [])
  assert.deepEqual(decide([treeDiff, svgDiff]).observed, [treeDiff, svgDiff])
  for (const message of [
    'browser network request failed',
    'browser console error',
    'baseline and candidate fixture input/action transcripts differ',
    'capture failed',
  ]) {
    const strict = { kind: 'operational', message }
    assert.deepEqual(decide([treeDiff, svgDiff, strict]).errors, [strict])
  }
  const changedSvg = difference(
    'svg:1:source',
    proofFingerprint('baseline SVG sha', 'altered SVG sha'),
  )
  const svgRejected = decide([treeDiff, changedSvg])
  assert.ok(svgRejected.errors.includes(changedSvg))
  assert.match(
    svgRejected.errors.at(-1).message,
    /unused or mismatched.*svg:1:source/,
  )
  const removedTree = difference('tree', proofFingerprint(original, removed))
  assert.ok(decide([removedTree, svgDiff]).errors.includes(removedTree))
  const viewport = difference(
    'svg:1:viewport',
    proofFingerprint({ width: 1 }, { width: 2 }),
  )
  assert.ok(decide([treeDiff, svgDiff, viewport]).errors.includes(viewport))
  const unapprovedCase = decideViewChanges({
    declaration,
    baseline,
    names: ['one', 'two', 'three'],
    result: { name: 'three', errors: [treeDiff] },
  }).result
  assert.deepEqual(unapprovedCase.errors, [treeDiff])
  for (const fingerprint of [undefined, null, '', 'bad', 'A'.repeat(64)]) {
    const missingOrMalformed = difference('tree', fingerprint)
    assert.ok(
      decide([missingOrMalformed, svgDiff]).errors.includes(missingOrMalformed),
    )
    const noApproval = decideViewChanges({
      declaration,
      baseline,
      names: ['one', 'two', 'three'],
      result: { name: 'three', errors: [missingOrMalformed] },
    }).result
    assert.deepEqual(noApproval.errors, [missingOrMalformed])
  }
  assert.match(
    decide([treeDiff]).errors[0].message,
    /unused or mismatched.*svg:1:source/,
  )
  assert.equal(decide([], { baseline: 'b'.repeat(40) }).intended, false)
  assert.deepEqual(decide([treeDiff], { baseline: 'b'.repeat(40) }).errors, [
    treeDiff,
  ])
  assert.throws(() => decide([], { names: ['one'] }), /unknown cases: two/)
  assert.equal(
    decideViewChanges({ declaration: null, baseline }).intended,
    null,
  )
})

test('view approvals apply only to listed exact baselines with the same proofs', () => {
  const first = 'a'.repeat(40)
  const second = 'b'.repeat(40)
  const tree = proofFingerprint('before', 'after')
  const declaration = JSON.stringify({
    baseline: [first, second.toUpperCase()],
    reason: 'Same reviewed difference',
    cases: { one: { tree } },
  })
  const difference = { kind: 'difference', key: 'tree', fingerprint: tree }
  const decide = (baseline, errors = [difference], names = ['one']) =>
    decideViewChanges({
      declaration,
      baseline,
      names,
      result: { name: 'one', errors },
    })

  for (const baseline of [first.toUpperCase(), second]) {
    const accepted = decide(baseline)
    assert.equal(accepted.intended.applied, true)
    assert.deepEqual(accepted.result.errors, [])
    assert.throws(() => decide(baseline, [], []), /unknown cases: one/)
    assert.match(decide(baseline, []).result.errors[0].message, /unused/)
    const changed = { ...difference, fingerprint: 'c'.repeat(64) }
    const rejected = decide(baseline, [changed]).result.errors
    assert.ok(rejected.includes(changed))
    assert.match(rejected.at(-1).message, /unused or mismatched/)
  }
  const unlisted = decide('c'.repeat(40))
  assert.equal(unlisted.intended.applied, false)
  assert.deepEqual(unlisted.result.errors, [difference])
  assert.deepEqual(unlisted.intended.baseline, [first, second.toUpperCase()])
})

test('canonical tree proof retains structure and normalizes moved native clients independently', () => {
  const baseline = {
    children: [
      { press: { handle: 31 }, props: { module: '/tmp/base/hooks/a.ts' } },
    ],
  }
  const candidate = {
    children: [
      { press: { handle: 72 }, props: { module: '/tmp/candidate/hooks/a.ts' } },
    ],
  }
  assert.deepEqual(
    canonicalTree(baseline, '/tmp/base'),
    canonicalTree(candidate, '/tmp/candidate'),
  )
  const added = {
    children: [{ props: { module: '/tmp/candidate/hooks/a.ts' } }],
  }
  assert.equal(
    canonicalTree(added, '/tmp/candidate').children[0].props.module,
    'hooks/a.ts',
  )
  assert.notEqual(
    proofFingerprint(
      canonicalTree(baseline, '/tmp/base'),
      canonicalTree(candidate, '/tmp/candidate'),
    ),
    proofFingerprint(
      canonicalTree(baseline, '/tmp/base'),
      canonicalTree(added, '/tmp/candidate'),
    ),
  )
  assert.notDeepEqual(
    canonicalTree({ press: { handle: '31' } }, '/tmp/base'),
    canonicalTree({ press: { handle: 31 } }, '/tmp/base'),
  )
  assert.notDeepEqual(
    canonicalTree({ press: {} }, '/tmp/base'),
    canonicalTree({ press: { handle: 31 } }, '/tmp/base'),
  )
  assert.notDeepEqual(
    canonicalTree({ module: '/tmp/elsewhere/a.ts' }, '/tmp/base'),
    canonicalTree({ module: 'a.ts' }, '/tmp/base'),
  )
})

test('view change declarations reject malformed and blanket approvals', () => {
  const baseline = 'a'.repeat(40)
  const good = {
    baseline,
    reason: 'reason',
    cases: { one: { tree: 'a'.repeat(64) } },
  }
  const bad = [
    '{',
    'null',
    JSON.stringify({ ...good, baseline: 'abc' }),
    JSON.stringify({ ...good, baseline: [] }),
    JSON.stringify({ ...good, baseline: [baseline, baseline.toUpperCase()] }),
    JSON.stringify({ ...good, baseline: [baseline, 'abc'] }),
    JSON.stringify({ ...good, baseline: [baseline, null] }),
    JSON.stringify({ ...good, baseline: { sha: baseline } }),
    JSON.stringify({ ...good, reason: '  ' }),
    JSON.stringify({ ...good, reason: 1 }),
    JSON.stringify({ ...good, cases: ['one'] }),
    JSON.stringify({ ...good, cases: { one: {} } }),
    JSON.stringify({ ...good, cases: { one: { tree: 'bad' } } }),
    JSON.stringify({
      ...good,
      cases: { one: { 'browser:html': 'a'.repeat(64) } },
    }),
    JSON.stringify({
      ...good,
      cases: { one: { 'svg:01:source': 'a'.repeat(64) } },
    }),
  ]
  for (const declaration of bad)
    assert.throws(
      () => decideViewChanges({ declaration, baseline }),
      /view changes declaration:/,
    )
})

test('view fixture contract rejects divergent inputs and unperformed actions', () => {
  const scenario = {
    id: 'example',
    component: 'Pane',
    surface: 'desktop',
    theme: 'dark',
    lang: 'en',
    tab: 'map',
    phase: 'ready',
    view3d: true,
    browser3d: true,
    transition: 'none',
  }
  const settings = {
    openMd: 'default',
    openOther: 'default',
    hover: true,
    band: true,
  }
  const capture = {
    fixture: {
      input: {
        scenario,
        semantic: false,
        clock: 10000,
        cwd: '/work/demo',
        home: '/home/example',
        files: ['notes/a.md'],
        noteBody: '# Note A',
        listing: 'files',
        state: {
          tab: 'map',
          lang: 'en',
          view3d: true,
          events: {
            shape: 'events-1',
            value: [{ k: 'read', p: 'notes/a.md' }],
          },
          meter: { shape: 'meter-1', value: { window: 200000 } },
          settings: { shape: 'settings-1', value: settings },
        },
        store: { lang: 'en', settings },
        usage: { startedAt: 0 },
      },
      actions: ['open-3d'],
    },
  }
  const candidateCapture = structuredClone(capture)
  candidateCapture.fixture.actions = ['open-browser']
  assert.equal(fixtureInputProblem(scenario, capture, candidateCapture), null)
  const webBaseline = structuredClone(candidateCapture)
  webBaseline.fixture.actions = ['copy-browser-link']
  assert.equal(
    fixtureInputProblem(scenario, webBaseline, candidateCapture),
    null,
  )
  const changed = structuredClone(candidateCapture)
  changed.fixture.input.state.events.value[0].p = 'notes/other.md'
  assert.match(fixtureInputProblem(scenario, capture, changed), /inputs differ/)
  const omitted = structuredClone(candidateCapture)
  omitted.fixture.actions = []
  assert.match(
    fixtureInputProblem(scenario, capture, omitted),
    /expected actions/,
  )
  assert.match(
    fixtureInputProblem(scenario, omitted, candidateCapture),
    /baseline fixture did not complete the expected actions/,
  )
  const missing = structuredClone(candidateCapture)
  delete missing.fixture.input.state.meter
  assert.match(fixtureInputProblem(scenario, capture, missing), /seeded state/)
  assert.match(
    fixtureInputProblem(scenario, capture, {}),
    /transcript is missing/,
  )
  for (const [transition, action] of [
    ['follow', 'follow'],
    ['replay', 'play'],
  ]) {
    const nextScenario = { ...scenario, browser3d: false, transition }
    const next = structuredClone(capture)
    next.fixture.input.scenario = nextScenario
    next.fixture.actions = [action]
    const candidateNext = structuredClone(next)
    candidateNext.fixture.actions = []
    assert.equal(fixtureInputProblem(nextScenario, next, candidateNext), null)
    next.fixture.actions = []
    assert.match(
      fixtureInputProblem(nextScenario, next, candidateNext),
      /expected actions/,
    )
  }
})
