import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  compareSemver,
  escapeWorkflowData,
  escapeWorkflowProperty,
  formatErrorAnnotation,
  parseSemver,
  resolveCli,
  runAction,
  writeSummary,
} from '../action/lib.mjs'
import { parse as parseYaml } from 'yaml'
import { generate } from '../src/generate.js'
import { MANIFEST_PATH } from '../src/manifest.js'

const REPO_ROOT = process.cwd()

const tempDirs: string[] = []

function makeTempDir(prefix = 'eh-action-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

interface FakeNpmOptions {
  installedVersion?: string
  installMode?:
    | 'install-local'
    | 'e404'
    | 'e404-tarball'
    | 'e404-scoped-other'
    | 'etarget'
    | 'e500'
    | 'network'
    | 'transitive-e404'
  sourceBuildMode?: 'copy-dist' | 'fail-ci'
  customCliScript?: string
}

interface FakeNpmHandle {
  binDir: string
  logPath: string
  readCalls: () => Array<{
    args: string[]
    cwd: string
    env: { NODE_ENV: string | null; npm_config_omit: string | null; npm_config_production: string | null }
  }>
}

function createOfflineNpmShim(opts: FakeNpmOptions = {}): FakeNpmHandle {
  const root = makeTempDir('eh-npm-shim-')
  const binDir = join(root, 'bin')
  const logPath = join(root, 'npm-calls.jsonl')
  mkdirSync(binDir, { recursive: true })

  const script = `#!/usr/bin/env node
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = ${JSON.stringify(REPO_ROOT)}
const LOG_PATH = ${JSON.stringify(logPath)}
const OPTS = ${JSON.stringify(opts)}

const args = process.argv.slice(2)
appendFileSync(
  LOG_PATH,
  JSON.stringify({
    args,
    cwd: process.cwd(),
    env: {
      NODE_ENV: process.env.NODE_ENV ?? null,
      npm_config_omit: process.env.npm_config_omit ?? null,
      npm_config_production: process.env.npm_config_production ?? null,
    },
  }) + '\\n',
)

const cmd = args[0]

if (cmd === '--version') {
  process.stdout.write('11.0.0\\n')
  process.exit(0)
}

if (cmd === 'ci') {
  if (OPTS.sourceBuildMode === 'fail-ci') {
    process.stderr.write('npm error code E500\\nnpm error ci failed\\n')
    process.exit(1)
  }
  const required = ['package.json', 'package-lock.json', 'tsconfig.json', 'src', 'schemas', 'checks']
  for (const item of required) {
    if (!existsSync(join(process.cwd(), item))) {
      process.stderr.write('Missing copied source item: ' + item + '\\n')
      process.exit(1)
    }
  }
  if (!existsSync(join(process.cwd(), 'node_modules'))) {
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(process.cwd(), 'node_modules'), 'dir')
  }
  process.exit(0)
}

if (cmd === 'run' && args[1] === 'build') {
  cpSync(join(REPO_ROOT, 'dist'), join(process.cwd(), 'dist'), { recursive: true })
  process.exit(0)
}

if (cmd === 'install') {
  const mode = OPTS.installMode ?? 'install-local'
  let prefix = process.cwd()
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prefix' && args[i + 1]) {
      prefix = args[i + 1]
    }
  }
  const spec = args[args.length - 1] ?? ''
  if (mode === 'e404') {
    const err = {
      error: {
        code: 'E404',
        summary: '404 Not Found - GET https://registry.npmjs.org/everyharness - Not found',
        detail: "404  '" + spec + "' is not in this registry.",
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code E404\\nnpm error 404 ' + spec + ' is not in this registry.\\n')
    process.exit(1)
  }
  if (mode === 'e404-tarball') {
    const err = {
      error: {
        code: 'E404',
        summary: '404 Not Found - GET https://registry.npmjs.org/everyharness/-/everyharness-1.1.0.tgz - Not found',
        detail: 'tarball missing',
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code E404\\n')
    process.exit(1)
  }
  if (mode === 'e404-scoped-other') {
    const err = {
      error: {
        code: 'E404',
        summary: '404 Not Found - GET https://registry.npmjs.org/@other/everyharness - Not found',
        detail: 'scoped package missing',
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code E404\\n')
    process.exit(1)
  }
  if (mode === 'etarget') {
    const err = {
      error: {
        code: 'ETARGET',
        summary: 'No matching version found for ' + spec + '.',
        detail: 'In most cases you or one of your dependencies are requesting a package version that does not exist.',
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code ETARGET\\nnpm error notarget No matching version found for ' + spec + '.\\n')
    process.exit(1)
  }
  if (mode === 'e500') {
    const err = {
      error: {
        code: 'E500',
        summary: '500 Internal Server Error - GET https://registry.npmjs.org/everyharness',
        detail: 'registry unavailable',
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code E500\\nnpm error 500 Internal Server Error\\n')
    process.exit(1)
  }
  if (mode === 'network') {
    const err = {
      error: {
        code: 'ENOTFOUND',
        summary: 'request to https://registry.npmjs.org/everyharness failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
        detail: 'network error',
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code ENOTFOUND\\nnpm error network error\\n')
    process.exit(1)
  }
  if (mode === 'transitive-e404') {
    const err = {
      error: {
        code: 'E404',
        summary: '404 Not Found - GET https://registry.npmjs.org/some-transitive-dep - Not found',
        detail: 'transitive dependency missing',
      },
    }
    process.stdout.write(JSON.stringify(err) + '\\n')
    process.stderr.write('npm error code E404\\nnpm error 404 some-transitive-dep\\n')
    process.exit(1)
  }

  const pkgDir = join(prefix, 'node_modules', 'everyharness')
  mkdirSync(pkgDir, { recursive: true })
  const basePkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const installedVersion = OPTS.installedVersion ?? basePkg.version
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ ...basePkg, version: installedVersion }, null, 2),
  )
  cpSync(join(REPO_ROOT, 'dist'), join(pkgDir, 'dist'), { recursive: true })
  if (OPTS.customCliScript) {
    writeFileSync(join(pkgDir, 'dist', 'cli.js'), OPTS.customCliScript, 'utf8')
  }
  cpSync(join(REPO_ROOT, 'schemas'), join(pkgDir, 'schemas'), { recursive: true })
  cpSync(join(REPO_ROOT, 'checks'), join(pkgDir, 'checks'), { recursive: true })
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(prefix, 'node_modules', 'everyharness', 'node_modules'), 'dir')
  process.stdout.write(JSON.stringify({ added: 1 }) + '\\n')
  process.exit(0)
}

process.stderr.write('Unexpected npm invocation: ' + args.join(' ') + '\\n')
process.exit(1)
`
  const npmPath = join(binDir, 'npm')
  writeFileSync(npmPath, script, 'utf8')
  chmodSync(npmPath, 0o755)

  return {
    binDir,
    logPath,
    readCalls: () => {
      if (!existsSync(logPath)) return []
      return readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              args: string[]
              cwd: string
              env: { NODE_ENV: string | null; npm_config_omit: string | null; npm_config_production: string | null }
            },
        )
    },
  }
}

function makeMemoryStreams() {
  let out = ''
  let err = ''
  return {
    stdout: {
      write(chunk: string) {
        out += chunk
        return true
      },
    },
    stderr: {
      write(chunk: string) {
        err += chunk
        return true
      },
    },
    getStdout: () => out,
    getStderr: () => err,
  }
}

function parseGithubOutputs(outputFile: string): Record<string, string> {
  const raw = readFileSync(outputFile, 'utf8')
  const map: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    if (!line) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    map[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return map
}

function createCleanGeneratedRepo(subDir?: string): { workspace: string; workdir: string } {
  const workspace = makeTempDir('eh-ws-')
  const workdir = subDir ? join(workspace, subDir) : workspace
  mkdirSync(workdir, { recursive: true })
  cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), workdir, { recursive: true })
  generate(workdir)
  return { workspace, workdir }
}

function snapshotTree(root: string): Record<string, string> {
  const acc: Record<string, string> = {}
  function walk(dir: string, rel: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, entry.name)
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(abs, nextRel)
      } else {
        const st = statSync(abs)
        acc[nextRel] = `${st.mode & 0o777}:${readFileSync(abs).toString('base64')}`
      }
    }
  }
  walk(root, '')
  return acc
}

describe('SemVer 2.0 parsing and comparison (Review Focus #3)', () => {
  it('enforces multi-digit numeric and prerelease precedence', () => {
    expect(compareSemver('1.10.0', '1.2.0')).toBe(1)
    expect(compareSemver('1.2.0', '1.10.0')).toBe(-1)
    expect(compareSemver('1.1.0-rc.1', '1.1.0')).toBe(-1)
    expect(compareSemver('1.1.0', '1.1.0-rc.1')).toBe(1)
    expect(compareSemver('1.2.0-alpha.1', '1.1.0')).toBe(1)
    expect(compareSemver('1.1.0-1', '1.1.0-alpha')).toBe(-1)
    expect(compareSemver('1.1.0-alpha.2', '1.1.0-alpha.10')).toBe(-1)
    expect(compareSemver('1.1.0-alpha', '1.1.0-alpha.1')).toBe(-1)
    expect(compareSemver('1.1.0+build.1', '1.1.0+build.2')).toBe(0)
  })

  it('rejects non-SemVer strings in parseSemver', () => {
    expect(parseSemver('1.1.0')).not.toBeNull()
    expect(parseSemver('1.2.0-alpha.1+exp.sha')).not.toBeNull()
    expect(parseSemver('latest')).toBeNull()
    expect(parseSemver('v1.1.0')).toBeNull()
    expect(parseSemver('01.1.0')).toBeNull()
    expect(parseSemver('1.1')).toBeNull()
    expect(parseSemver('1.1.0-01')).toBeNull()
  })
})

describe('Workflow escaping and annotation formatting (Review Focus #4)', () => {
  it('escapes %, CR, LF in data and also : and , in properties', () => {
    expect(escapeWorkflowData('100% fail\r\n::error::forged')).toBe('100%25 fail%0D%0A::error::forged')
    expect(escapeWorkflowProperty('dir:a,b%c\r\nd')).toBe('dir%3Aa%2Cb%25c%0D%0Ad')

    const line = formatErrorAnnotation({
      file: 'a:b,c%d\ne.yaml',
      title: 'Title: 1, 2\r\n100%',
      message: 'line 1\r\n::error::forged\n50% done',
    })
    expect(line).toBe(
      '::error file=a%3Ab%2Cc%25d%0Ae.yaml,title=Title%3A 1%2C 2%0D%0A100%25::line 1%0D%0A::error::forged%0A50%25 done',
    )
    expect(line).not.toMatch(/[\r\n]/)
    expect(formatErrorAnnotation({ message: 'plain error' })).toBe('::error::plain error')
  })

  it('caps emitted ::error annotations at 10 when >10 files are stale and keeps summary under 1 MiB', async () => {
    const { workspace, workdir } = createCleanGeneratedRepo()
    // Remove 15 generated files so >10 stale annotations would otherwise be emitted
    const manifest = JSON.parse(readFileSync(join(workdir, MANIFEST_PATH), 'utf8')) as {
      files: Record<string, unknown>
    }
    const targets = Object.keys(manifest.files).slice(0, 15)
    for (const rel of targets) {
      rmSync(join(workdir, rel))
    }

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-tmp-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(result.exitCode).toBe(3)
    const errorLines = streams
      .getStdout()
      .split('\n')
      .filter((l) => l.startsWith('::error'))
    expect(errorLines.length).toBe(10)
    expect(errorLines[0]).toContain('file=everyharness.yaml')
    expect(errorLines[0]).toContain('npx everyharness@1.1.0 generate')

    const summary = readFileSync(summaryFile, 'utf8')
    expect(Buffer.byteLength(summary, 'utf8')).toBeLessThan(1024 * 1024)
    for (const rel of targets) {
      expect(summary).toContain(rel)
    }
  })

  it('escapes multiline ConfigError stderr into a single ::error annotation without forged line breaks', async () => {
    const workspace = makeTempDir('eh-multiline-ws-')
    writeFileSync(
      join(workspace, 'everyharness.yaml'),
      'name: test-plugin\nversion: "1.0.0"\ndescription: test\nharnesses:\n  "bad\\n::error::forged\\n100%": {}\n',
    )

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-tmp-')
    const outFile = join(tempRoot, 'github-output.txt')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(result.exitCode).toBe(1)
    const errorLines = streams
      .getStdout()
      .split('\n')
      .filter((l) => l.startsWith('::error'))
    expect(errorLines.length).toBe(1)
    expect(errorLines[0]).not.toContain('\r')
    expect(errorLines[0]).toContain('%0A::error::forged%0A')
    expect(errorLines[0]).toContain('100%25')
  })

  it('wraps raw CLI stdout/stderr containing multiline ::error:: / ::add-mask:: inside ::stop-commands::<token>', async () => {
    const { workspace } = createCleanGeneratedRepo()
    const customCliScript = `
process.stdout.write("normal out\\n::error::forged-out\\n::add-mask::secret-out")
process.stderr.write("normal err\\n::error::forged-err\\n::add-mask::secret-err")
process.exit(0)
`
    const npm = createOfflineNpmShim({ installedVersion: '1.1.0', customCliScript })
    const tempRoot = makeTempDir('eh-stopcmd-')
    const outFile = join(tempRoot, 'github-output.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: '1.1.0',
      },
    })

    expect(res.exitCode).toBe(0)
    const outMatch = /^::stop-commands::([0-9a-f]{32})\n([\s\S]*)\n::([0-9a-f]{32})::\n$/.exec(streams.getStdout())
    expect(outMatch).not.toBeNull()
    expect(outMatch![1]).toBe(outMatch![3])
    expect(outMatch![2]).toContain('::error::forged-out')
    expect(outMatch![2]).toContain('::add-mask::secret-out')

    const errMatch = /^::stop-commands::([0-9a-f]{32})\n([\s\S]*)\n::([0-9a-f]{32})::\n$/.exec(streams.getStderr())
    expect(errMatch).not.toBeNull()
    expect(errMatch![1]).toBe(errMatch![3])
    expect(errMatch![2]).toContain('::error::forged-err')
    expect(errMatch![2]).toContain('::add-mask::secret-err')
  })

  it('collapses 13+ stale items into 1 Stale generated files annotation without crowding out drift/version/schema, and renders errors above collapsed warnings in summary', async () => {
    const { workspace, workdir } = createCleanGeneratedRepo()
    const yamlPath = join(workdir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
    generate(workdir)

    // Edit description -> 13+ stale lines; tamper GEMINI.md -> drift; mismatch release.json -> version; keep .claude-plugin/plugin.json schema error
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Updated description triggering 13+ stale files',
      ),
    )
    writeFileSync(join(workdir, 'GEMINI.md'), 'hand tampered\n')
    writeFileSync(join(workdir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-collapse-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(result.exitCode).toBe(3)
    const errorLines = streams
      .getStdout()
      .split('\n')
      .filter((l) => l.startsWith('::error'))
    expect(errorLines.length).toBeLessThanOrEqual(10)
    const staleAnns = errorLines.filter((l) => l.startsWith('::error file=everyharness.yaml,title=Stale generated files::'))
    expect(staleAnns).toHaveLength(1)
    expect(staleAnns[0]).toContain('npx everyharness@1.1.0 generate')
    expect(errorLines.some((l) => l.startsWith('::error file=GEMINI.md,'))).toBe(true)
    expect(errorLines.some((l) => l.startsWith('::error file=release.json,'))).toBe(true)
    expect(errorLines.some((l) => l.startsWith('::error file=.claude-plugin/plugin.json,title=Schema validation error::'))).toBe(true)

    const summary = readFileSync(summaryFile, 'utf8')
    const diagIdx = summary.indexOf('#### Diagnostics')
    const detailsIdx = summary.indexOf('<details>')
    expect(diagIdx).toBeGreaterThan(-1)
    expect(detailsIdx).toBeGreaterThan(diagIdx)
    expect(summary).toMatch(/<summary>Warnings \(\d+\)<\/summary>/)
    const diagSection = summary.slice(diagIdx, detailsIdx)
    expect(diagSection).not.toContain('`warning: ')
    expect(diagSection).toContain('drift: GEMINI.md')
    expect(summary.slice(detailsIdx)).toContain('`warning: ')
  })

  it('truncates GITHUB_STEP_SUMMARY strictly under 1 MiB on valid UTF-8 boundaries', () => {
    const tempRoot = makeTempDir('eh-summary-')
    const summaryFile = join(tempRoot, 'summary.md')
    const oversized = '🚀日本語line-'.repeat(120_000)
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(1024 * 1024)

    writeSummary(summaryFile, oversized)
    const buf = readFileSync(summaryFile)
    expect(buf.byteLength).toBeLessThan(1024 * 1024)
    const decoded = buf.toString('utf8')
    expect(decoded).toContain('Summary truncated to stay under 1 MiB')
    expect(decoded).not.toContain('\uFFFD')
  })
})

describe('Platform, input validation, and environment preflight', () => {
  it('fails fast on win32, writes default outputs, and mentions ubuntu-latest', async () => {
    const tempRoot = makeTempDir('eh-win32-')
    const outFile = join(tempRoot, 'github-output.txt')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'win32',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        GITHUB_OUTPUT: outFile,
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.outputs).toEqual({
      changed: 'false',
      committed: 'false',
      'commit-sha': '',
      'resolved-version': '',
    })
    expect(parseGithubOutputs(outFile)).toEqual(result.outputs)
    expect(streams.getStdout()).toContain('::error')
    expect(streams.getStdout()).toContain('ubuntu-latest')
  })

  it('rejects invalid mode, drift=overwrite in check mode, escaping working-directory, and missing npm', async () => {
    const { workspace } = createCleanGeneratedRepo()
    const outsideDir = makeTempDir('eh-outside-')
    symlinkSync(outsideDir, join(workspace, 'escape-link'))

    const cases: Array<{ name: string; envOverrides: Record<string, string>; expectedText?: RegExp }> = [
      { name: 'bogus mode', envOverrides: { INPUT_MODE: 'bogus' } },
      { name: 'bogus drift', envOverrides: { INPUT_DRIFT: 'bogus' } },
      { name: 'drift=overwrite with mode=check', envOverrides: { INPUT_MODE: 'check', INPUT_DRIFT: 'overwrite' } },
      { name: 'relative escaping working-directory', envOverrides: { 'INPUT_WORKING-DIRECTORY': '../outside' } },
      { name: 'absolute working-directory', envOverrides: { 'INPUT_WORKING-DIRECTORY': '/tmp' } },
      { name: 'symlink escaping working-directory', envOverrides: { 'INPUT_WORKING-DIRECTORY': 'escape-link' } },
      {
        name: 'missing npm on PATH',
        envOverrides: { PATH: makeTempDir('eh-empty-path-') },
        expectedText: /setup-node|npm/i,
      },
    ]

    for (const c of cases) {
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-case-')
      const outFile = join(tempRoot, 'github-output.txt')
      const streams = makeMemoryStreams()
      const result = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: workspace,
          GITHUB_OUTPUT: outFile,
          INPUT_MODE: 'check',
          ...c.envOverrides,
        },
      })

      expect(result.exitCode, c.name).toBe(1)
      expect(parseGithubOutputs(outFile), c.name).toEqual({
        changed: 'false',
        committed: 'false',
        'commit-sha': '',
        'resolved-version': '',
      })
      expect(streams.getStdout(), c.name).toContain('::error')
      if (c.expectedText) {
        expect(streams.getStdout(), c.name).toMatch(c.expectedText)
      }
    }
  })
})

describe('CLI version resolution & no-downgrade guard (offline npm shim)', () => {
  it('default version="" installs everyharness@1.1.0 with --ignore-scripts --no-audit --no-fund', () => {
    const { workdir } = createCleanGeneratedRepo()
    const npm = createOfflineNpmShim({ installedVersion: '1.1.0', installMode: 'install-local' })
    const tempRoot = makeTempDir('eh-res-')

    const resolved = resolveCli({
      versionInput: '',
      workdir,
      actionRoot: REPO_ROOT,
      tempRoot,
      env: { PATH: `${npm.binDir}:${process.env.PATH}` },
    })

    expect(resolved.cliVersion).toBe('1.1.0')
    expect(resolved.resolvedVersionLabel).toBe('1.1.0')
    expect(existsSync(resolved.cliPath)).toBe(true)

    const calls = npm.readCalls()
    const installCall = calls.find((c) => c.args[0] === 'install')
    expect(installCall).toBeDefined()
    expect(installCall!.args).toContain('--ignore-scripts')
    expect(installCall!.args).toContain('--no-audit')
    expect(installCall!.args).toContain('--no-fund')
    expect(installCall!.args).toContain('everyharness@1.1.0')
  })

  it('default version="" fails cleanly on npm errors (including E404/ETARGET) without silent fallback to source', async () => {
    for (const failMode of ['e404', 'e404-tarball', 'etarget', 'e500', 'network', 'transitive-e404', 'e404-scoped-other'] as const) {
      const { workspace } = createCleanGeneratedRepo()
      const npm = createOfflineNpmShim({ installMode: failMode })
      const tempRoot = makeTempDir('eh-nofb-')
      const outFile = join(tempRoot, 'github-output.txt')
      const summaryFile = join(tempRoot, 'github-summary.md')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          INPUT_MODE: 'check',
          INPUT_VERSION: '',
        },
      })

      expect(res.exitCode, failMode).toBe(1)
      expect(res.outputs['resolved-version'], failMode).toBe('')
      expect(npm.readCalls().some((c) => c.args[0] === 'ci'), failMode).toBe(false)
      expect(streams.getStdout(), failMode).toContain('::error')
      expect(readFileSync(summaryFile, 'utf8'), failMode).toContain('Failed')
    }
  })

  it('accepts npm semver ranges (^1.1.0, ~1.1.0) when resolved >= 1.1.0 and overrides NODE_ENV=production in buildFromSource', () => {
    const { workdir } = createCleanGeneratedRepo()

    for (const range of ['^1.1.0', '~1.1.0']) {
      const npm = createOfflineNpmShim({ installedVersion: '1.1.0' })
      const tempRoot = makeTempDir('eh-range-')
      const res = resolveCli({
        versionInput: range,
        workdir,
        actionRoot: REPO_ROOT,
        tempRoot,
        env: { PATH: `${npm.binDir}:${process.env.PATH}` },
      })
      expect(res.cliVersion).toBe('1.1.0')
      const installCall = npm.readCalls().find((c) => c.args[0] === 'install')
      expect(installCall?.args).toContain(`everyharness@${range}`)
    }

    // buildFromSource must force devDependencies install even if caller sets NODE_ENV=production
    {
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-prod-src-')
      const res = resolveCli({
        versionInput: 'source',
        workdir,
        actionRoot: REPO_ROOT,
        tempRoot,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          NODE_ENV: 'production',
          npm_config_omit: 'dev',
          npm_config_production: 'true',
        },
      })
      expect(res.resolvedVersionLabel).toBe('source@1.1.0')
      const ciCall = npm.readCalls().find((c) => c.args[0] === 'ci')
      expect(ciCall).toBeDefined()
      expect(ciCall!.env).toEqual({
        NODE_ENV: 'development',
        npm_config_omit: '',
        npm_config_production: 'false',
      })
    }
  })

  it('rejects < 1.1.0 versions (explicit 1.0.0, 1.1.0-rc.1, dist-tag resolving to 1.0.0, or manifest < 1.1.0 / mutable latest)', () => {
    const { workdir } = createCleanGeneratedRepo()

    for (const badExplicit of ['1.0.0', '1.1.0-rc.1', 'foo/bar', '-flag']) {
      const npm = createOfflineNpmShim({ installedVersion: badExplicit })
      const tempRoot = makeTempDir('eh-floor-')
      expect(() =>
        resolveCli({
          versionInput: badExplicit,
          workdir,
          actionRoot: REPO_ROOT,
          tempRoot,
          env: { PATH: `${npm.binDir}:${process.env.PATH}` },
        }),
      ).toThrow()
    }

    // Explicit dist-tag resolving to 1.0.0 on npm
    {
      const npm = createOfflineNpmShim({ installedVersion: '1.0.0' })
      const tempRoot = makeTempDir('eh-dist-')
      expect(() =>
        resolveCli({
          versionInput: 'legacy',
          workdir,
          actionRoot: REPO_ROOT,
          tempRoot,
          env: { PATH: `${npm.binDir}:${process.env.PATH}` },
        }),
      ).toThrow(/1\.1\.0/)
    }

    // version: 'manifest' cases
    for (const tool of ['everyharness@1.0.0', 'everyharness@1.1.0-rc.1', 'everyharness@latest']) {
      const manifestPath = join(workdir, MANIFEST_PATH)
      const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as { tool: string }
      m.tool = tool
      writeFileSync(manifestPath, JSON.stringify(m, null, 2))
      const npm = createOfflineNpmShim({ installedVersion: '1.0.0' })
      const tempRoot = makeTempDir('eh-man-')
      expect(() =>
        resolveCli({
          versionInput: 'manifest',
          workdir,
          actionRoot: REPO_ROOT,
          tempRoot,
          env: { PATH: `${npm.binDir}:${process.env.PATH}` },
        }),
      ).toThrow()
    }
  })

  it('enforces SemVer no-downgrade guard when manifest tool > resolved CLI (e.g. 1.2.0-alpha.1 vs 1.1.0) and allows upgrades (1.0.0 vs 1.1.0)', () => {
    const { workdir } = createCleanGeneratedRepo()
    const manifestPath = join(workdir, MANIFEST_PATH)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { tool: string }

    // Manifest created by 1.2.0-alpha.1 (> 1.1.0) must trigger no-downgrade guard
    manifest.tool = 'everyharness@1.2.0-alpha.1'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

    const npm = createOfflineNpmShim({ installedVersion: '1.1.0' })
    const tempRoot = makeTempDir('eh-nodown-')
    expect(() =>
      resolveCli({
        versionInput: '',
        workdir,
        actionRoot: REPO_ROOT,
        tempRoot,
        env: { PATH: `${npm.binDir}:${process.env.PATH}` },
      }),
    ).toThrow(/newer than resolved CLI 1\.1\.0/)

    // Manifest created by 1.0.0 (< 1.1.0) is an upgrade and must pass
    manifest.tool = 'everyharness@1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

    const upgraded = resolveCli({
      versionInput: 'source',
      workdir,
      actionRoot: REPO_ROOT,
      tempRoot,
      env: { PATH: `${npm.binDir}:${process.env.PATH}` },
    })
    expect(upgraded.resolvedVersionLabel).toBe('source@1.1.0')
  })

  it('resolves valid version="manifest" and explicit version=">= 1.1.0" with --ignore-scripts', () => {
    const { workdir } = createCleanGeneratedRepo()
    {
      const npm = createOfflineNpmShim({ installedVersion: '1.1.0' })
      const tempRoot = makeTempDir('eh-man-ok-')
      const res = resolveCli({
        versionInput: 'manifest',
        workdir,
        actionRoot: REPO_ROOT,
        tempRoot,
        env: { PATH: `${npm.binDir}:${process.env.PATH}` },
      })
      expect(res.cliVersion).toBe('1.1.0')
      const installCall = npm.readCalls().find((c) => c.args[0] === 'install')
      expect(installCall?.args).toContain('--ignore-scripts')
      expect(installCall?.args).toContain('everyharness@1.1.0')
    }

    {
      const npm = createOfflineNpmShim({ installedVersion: '1.2.0' })
      const tempRoot = makeTempDir('eh-exp-ok-')
      const res = resolveCli({
        versionInput: '1.2.0',
        workdir,
        actionRoot: REPO_ROOT,
        tempRoot,
        env: { PATH: `${npm.binDir}:${process.env.PATH}` },
      })
      expect(res.cliVersion).toBe('1.2.0')
      expect(res.resolvedVersionLabel).toBe('1.2.0')
    }
  })
})

describe('mode: check end-to-end execution', () => {
  it('returns exitCode 0, changed=false, committed=false, and writes clean summary for fresh kitchen-sink repo', async () => {
    const { workspace } = createCleanGeneratedRepo()
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-check-clean-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.outputs).toEqual({
      changed: 'false',
      committed: 'false',
      'commit-sha': '',
      'resolved-version': 'source@1.1.0',
    })
    expect(parseGithubOutputs(outFile)).toEqual(result.outputs)
    expect(streams.getStdout()).not.toContain('::error')
    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary.toLowerCase()).toContain('clean')
  })

  it('returns exitCode 3, changed=true, leaves workdir untouched, and names npx everyharness@1.1.0 generate on stale config', async () => {
    const { workspace, workdir } = createCleanGeneratedRepo('packages/my-plugin')
    const yamlPath = join(workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'),
    )
    const beforeSnapshot = snapshotTree(workdir)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-check-stale-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': './packages/my-plugin/',
      },
    })

    expect(result.exitCode).toBe(3)
    expect(result.outputs).toEqual({
      changed: 'true',
      committed: 'false',
      'commit-sha': '',
      'resolved-version': 'source@1.1.0',
    })
    expect(parseGithubOutputs(outFile)).toEqual(result.outputs)
    expect(snapshotTree(workdir)).toEqual(beforeSnapshot)
    expect(streams.getStdout()).toContain('::error file=packages/my-plugin/everyharness.yaml')
    expect(streams.getStdout()).toContain('npx everyharness@1.1.0 generate')
    expect(readFileSync(summaryFile, 'utf8')).toContain('GEMINI.md')
  })

  it('returns exitCode 2 and changed=false on schema-only errors', async () => {
    const workspace = makeTempDir('eh-schema-ws-')
    cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), workspace, { recursive: true })
    const yamlPath = join(workspace, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'),
    )
    generate(workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-schema-tmp-')
    const outFile = join(tempRoot, 'github-output.txt')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(result.exitCode).toBe(2)
    expect(result.outputs.changed).toBe('false')
    expect(result.outputs.committed).toBe('false')
    expect(streams.getStdout()).toContain('::error')
    expect(streams.getStdout()).toContain('.claude-plugin/plugin.json')
  })

  it('executes cleanly as action/run.mjs entrypoint via node subprocess', () => {
    const { workspace } = createCleanGeneratedRepo()
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-subproc-')
    const outFile = join(tempRoot, 'github-output.txt')

    const res = spawnSync(process.execPath, [resolve(REPO_ROOT, 'action/run.mjs')], {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.status).toBe(0)
    expect(parseGithubOutputs(outFile)).toEqual({
      changed: 'false',
      committed: 'false',
      'commit-sha': '',
      'resolved-version': 'source@1.1.0',
    })
  })

  it('returns exitCode 3 on release.json version mismatch and exitCode 1 when manifest is missing', async () => {
    // release.json version mismatch -> exit 3, changed=true, ::error on release.json
    const { workspace } = createCleanGeneratedRepo()
    writeFileSync(join(workspace, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-bump-drift-')
    const outFile = join(tempRoot, 'github-output.txt')
    const streams = makeMemoryStreams()

    const mismatchRes = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })
    expect(mismatchRes.exitCode).toBe(3)
    expect(mismatchRes.outputs.changed).toBe('true')
    expect(streams.getStdout()).toContain('::error file=release.json')

    // Missing manifest -> exit 1, changed=false
    const ungenerated = makeTempDir('eh-nomanifest-')
    cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), ungenerated, { recursive: true })
    const outFile2 = join(tempRoot, 'github-output-2.txt')
    const streams2 = makeMemoryStreams()
    const missingRes = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams2.stdout,
      stderr: streams2.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: ungenerated,
        GITHUB_OUTPUT: outFile2,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })
    expect(missingRes.exitCode).toBe(1)
    expect(missingRes.outputs.changed).toBe('false')
    expect(streams2.getStdout()).toContain('::error')
  })

  it('recommends bump <version> (not generate) in GITHUB_STEP_SUMMARY on release.json version mismatch in mode: check', async () => {
    const { workspace } = createCleanGeneratedRepo()
    writeFileSync(join(workspace, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-check-bump-summary-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(3)
    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary).toContain('- **Remediation:** Run `npx everyharness@1.1.0 bump <version>`')
    expect(summary).not.toContain('npx everyharness@1.1.0 generate')
    expect(summary).not.toContain('everyharness generate')
  })

  it('recommends both generate and bump <version> in GITHUB_STEP_SUMMARY when both stale generation and release.json drift exist', async () => {
    const { workspace, workdir } = createCleanGeneratedRepo()
    writeFileSync(join(workdir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    const yamlPath = join(workdir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-check-both-summary-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(3)
    const summary = readFileSync(summaryFile, 'utf8')
    const remediationLine = summary.split('\n').find((l) => l.startsWith('- **Remediation:**')) ?? ''
    expect(remediationLine).toContain('npx everyharness@1.1.0 generate')
    expect(remediationLine).toContain('npx everyharness@1.1.0 bump <version>')
  })

  it('action.yml defines exact node24 metadata, inputs, and outputs with zero nested uses', () => {
    const parsed = parseYaml(readFileSync(join(REPO_ROOT, 'action.yml'), 'utf8')) as {
      name: string
      description: string
      branding: { icon: string; color: string }
      runs: { using: string; main: string }
      inputs: Record<string, { default?: string }>
      outputs: Record<string, unknown>
    }
    expect(parsed.name).toBe('everyharness')
    expect(parsed.description).toBe(
      'Validate or auto-regenerate multi-harness coding-agent plugin files from everyharness.yaml',
    )
    expect(parsed.branding).toEqual({ icon: 'layers', color: 'blue' })
    expect(parsed.runs).toEqual({ using: 'node24', main: 'action/run.mjs' })
    expect(Object.keys(parsed.inputs).sort()).toEqual([
      'commit-message',
      'drift',
      'mode',
      'version',
      'working-directory',
    ])
    expect(parsed.inputs.mode.default).toBe('check')
    expect(parsed.inputs.version.default).toBe('')
    expect(parsed.inputs.drift.default).toBe('')
    expect(parsed.inputs['working-directory'].default).toBe('.')
    expect(parsed.inputs['commit-message'].default).toBe('chore: regenerate everyharness files')
    expect(Object.keys(parsed.outputs).sort()).toEqual([
      'changed',
      'commit-sha',
      'committed',
      'resolved-version',
    ])
  })

  it('emits collapsed Stale generated files annotation on everyharness.yaml when README.md install markers are stale', async () => {
    const { workspace, workdir } = createCleanGeneratedRepo('packages/my-plugin')
    writeFileSync(
      join(workdir, 'README.md'),
      '# kitchen-sink\n\n<!-- everyharness:install:start -->\nstale install content\n<!-- everyharness:install:end -->\n',
    )

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-readme-stale-')
    const outFile = join(tempRoot, 'github-output.txt')
    const summaryFile = join(tempRoot, 'github-summary.md')
    const streams = makeMemoryStreams()

    const result = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'check',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
      },
    })

    expect(result.exitCode).toBe(3)
    expect(result.outputs.changed).toBe('true')
    const errorLines = streams
      .getStdout()
      .split('\n')
      .filter((l) => l.startsWith('::error'))
    expect(errorLines).toHaveLength(1)
    expect(errorLines[0]).toContain('::error file=packages/my-plugin/everyharness.yaml,title=Stale generated files::')
    expect(errorLines[0]).toContain('1 stale')
    expect(errorLines[0]).toContain('npx everyharness@1.1.0 generate --dir packages/my-plugin')
    expect(readFileSync(summaryFile, 'utf8')).toContain('README.md')
  })
})

const REAL_GIT = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim() || 'git'

interface ForwardingGitHandle {
  binDir: string
  readCalls: () => Array<{ args: string[]; cwd: string }>
}

function createForwardingGitShim(opts: { extraStdoutOnCommitBytes?: number } = {}): ForwardingGitHandle {
  const root = makeTempDir('eh-git-shim-')
  const binDir = join(root, 'bin')
  const logPath = join(root, 'git-calls.jsonl')
  mkdirSync(binDir, { recursive: true })

  const script = `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { appendFileSync, writeSync } from 'node:fs'

const REAL_GIT = ${JSON.stringify(REAL_GIT)}
const LOG_PATH = ${JSON.stringify(logPath)}
const EXTRA_COMMIT_BYTES = ${Number(opts.extraStdoutOnCommitBytes ?? 0)}

const args = process.argv.slice(2)
appendFileSync(
  LOG_PATH,
  JSON.stringify({
    args,
    cwd: process.cwd(),
    env: {
      NODE_ENV: process.env.NODE_ENV ?? null,
      npm_config_omit: process.env.npm_config_omit ?? null,
      npm_config_production: process.env.npm_config_production ?? null,
    },
  }) + '\\n',
)

const res = spawnSync(REAL_GIT, args, { stdio: ['inherit', 'pipe', 'pipe'] })
if (res.stdout && res.stdout.length > 0) writeSync(1, res.stdout)
if (res.stderr && res.stderr.length > 0) writeSync(2, res.stderr)
if ((res.status ?? 1) === 0 && args[0] === 'commit' && EXTRA_COMMIT_BYTES > 0) {
  const payload = Buffer.alloc(EXTRA_COMMIT_BYTES, 'a')
  let offset = 0
  while (offset < payload.length) {
    offset += writeSync(1, payload, offset, payload.length - offset)
  }
}
if (res.error) {
  writeSync(2, res.error.message + '\\n')
  process.exit(1)
}
process.exit(res.status ?? 1)
`
  const gitPath = join(binDir, 'git')
  writeFileSync(gitPath, script, 'utf8')
  chmodSync(gitPath, 0o755)

  return {
    binDir,
    readCalls: () => {
      if (!existsSync(logPath)) return []
      return readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              args: string[]
              cwd: string
              env: { NODE_ENV: string | null; npm_config_omit: string | null; npm_config_production: string | null }
            },
        )
    },
  }
}

function runGit(args: string[], cwd: string, extraEnv?: Record<string, string>): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...extraEnv,
    },
  })
  if (res.error || res.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (status ${res.status}): ${res.error?.message ?? ''}\n${res.stderr}\n${res.stdout}`,
    )
  }
  return res.stdout
}

function gitCommitAsTestUser(cwd: string, message: string): string {
  runGit(
    ['-c', 'user.name=Test Author', '-c', 'user.email=test@example.com', 'commit', '-m', message],
    cwd,
  )
  return runGit(['rev-parse', 'HEAD'], cwd).trim()
}

interface BareGitFixture {
  bareDir: string
  workspace: string
  workdir: string
  branch: string
  initialSha: string
}

function createGitPluginWithBareRemote(opts: {
  branch?: string
  subDir?: string
  generateInitial?: boolean
  mutateBeforeGenerate?: (workdir: string) => void
  extraRepoFiles?: Record<string, string>
} = {}): BareGitFixture {
  const branch = opts.branch ?? 'feat/x'
  const root = makeTempDir('eh-git-fixture-')
  const bareDir = join(root, 'remote.git')
  const workspace = join(root, 'workspace')

  runGit(['init', '--bare', bareDir], root)
  runGit(['--git-dir', bareDir, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`], root)

  mkdirSync(workspace, { recursive: true })
  runGit(['init', '-b', branch, workspace], workspace)
  runGit(['remote', 'add', 'origin', bareDir], workspace)

  const workdir = opts.subDir ? join(workspace, opts.subDir) : workspace
  mkdirSync(workdir, { recursive: true })
  cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), workdir, { recursive: true })
  if (opts.mutateBeforeGenerate) {
    opts.mutateBeforeGenerate(workdir)
  }
  if (opts.generateInitial !== false) {
    generate(workdir)
  }
  if (opts.extraRepoFiles) {
    for (const [rel, content] of Object.entries(opts.extraRepoFiles)) {
      const abs = join(workspace, rel)
      mkdirSync(join(abs, '..'), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
  }

  runGit(['add', '-A'], workspace)
  const initialSha = gitCommitAsTestUser(workspace, 'initial commit')
  runGit(['push', '-u', 'origin', branch], workspace)

  return { bareDir, workspace, workdir, branch, initialSha }
}

function writeEventPayload(tempDir: string, payload: unknown): string {
  const p = join(tempDir, 'event.json')
  writeFileSync(p, JSON.stringify(payload), 'utf8')
  return p
}

describe('mode: commit end-to-end execution with bare git remotes', () => {
  it('regenerates stale config, commits as github-actions[bot], pushes to bare remote, and is idempotent on second run', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Updated plugin description',
      ),
    )
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    const beforeRunSha = gitCommitAsTestUser(fixture.workspace, 'edit everyharness.yaml')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-commit-happy-')
    const outFile1 = join(tempRoot, 'out-1.txt')
    const summaryFile1 = join(tempRoot, 'summary-1.md')
    const streams1 = makeMemoryStreams()

    const res1 = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams1.stdout,
      stderr: streams1.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile1,
        GITHUB_STEP_SUMMARY: summaryFile1,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res1.exitCode).toBe(0)
    expect(res1.outputs.changed).toBe('true')
    expect(res1.outputs.committed).toBe('true')
    expect(res1.outputs['commit-sha']).toMatch(/^[0-9a-f]{40}$/)
    expect(res1.outputs['resolved-version']).toBe('source@1.1.0')
    expect(parseGithubOutputs(outFile1)).toEqual(res1.outputs)

    const remoteSha = runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()
    expect(remoteSha).toBe(res1.outputs['commit-sha'])
    expect(remoteSha).not.toBe(beforeRunSha)
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', `${remoteSha}^`], fixture.workspace).trim()).toBe(
      beforeRunSha,
    )

    const authorInfo = runGit(
      ['--git-dir', fixture.bareDir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s', remoteSha],
      fixture.workspace,
    ).trim()
    expect(authorInfo).toBe(
      'github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>|github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>|chore: regenerate everyharness files',
    )
    expect(readFileSync(summaryFile1, 'utf8')).toContain(remoteSha)

    // Immediate second run on the resulting checkout must be a no-op
    const outFile2 = join(tempRoot, 'out-2.txt')
    const summaryFile2 = join(tempRoot, 'summary-2.md')
    const streams2 = makeMemoryStreams()
    const res2 = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams2.stdout,
      stderr: streams2.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile2,
        GITHUB_STEP_SUMMARY: summaryFile2,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res2.exitCode).toBe(0)
    expect(res2.outputs).toEqual({
      changed: 'false',
      committed: 'false',
      'commit-sha': '',
      'resolved-version': 'source@1.1.0',
    })
    expect(parseGithubOutputs(outFile2)).toEqual(res2.outputs)
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      remoteSha,
    )
  })

  it('prunes stale files on remote and lists pruned paths in commit message body and summary', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'),
    )
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'exclude gemini')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-commit-prune-')
    const outFile = join(tempRoot, 'out.txt')
    const summaryFile = join(tempRoot, 'summary.md')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
        'INPUT_COMMIT-MESSAGE': 'chore: sync plugin outputs',
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs.committed).toBe('true')

    const remoteSha = res.outputs['commit-sha']
    const treeFiles = runGit(
      ['--git-dir', fixture.bareDir, 'ls-tree', '-r', '--name-only', remoteSha],
      fixture.workspace,
    )
      .trim()
      .split('\n')

    for (const pruned of ['GEMINI.md', 'gemini-extension.json', 'docs/install/gemini.md', 'commands/ks-hello.toml']) {
      expect(treeFiles).not.toContain(pruned)
    }

    const commitMsg = runGit(['--git-dir', fixture.bareDir, 'log', '-1', '--format=%B', remoteSha], fixture.workspace)
    expect(commitMsg).toContain('chore: sync plugin outputs')
    expect(commitMsg).toContain('Pruned stale files:')
    for (const pruned of ['GEMINI.md', 'gemini-extension.json', 'docs/install/gemini.md', 'commands/ks-hello.toml']) {
      expect(commitMsg).toContain(pruned)
    }

    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary).toContain('GEMINI.md')
    expect(summary).toContain('commands/ks-hello.toml')

    // README install matrix should also have been updated on remote
    const remoteReadme = runGit(
      ['--git-dir', fixture.bareDir, 'show', `${remoteSha}:README.md`],
      fixture.workspace,
    )
    expect(remoteReadme).not.toContain('Gemini CLI')
  })

  it('normalizes monorepo paths relative to git root, checks 100755 modes, and ignores sibling untracked files (Review Focus #1 & #2)', async () => {
    const fixture = createGitPluginWithBareRemote({
      branch: 'feat/x',
      subDir: 'packages/my-plugin',
      extraRepoFiles: { 'packages/other/notes.txt': 'keep me\n' },
    })

    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Monorepo updated description',
      ),
    )
    runGit(['add', 'packages/my-plugin/everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'edit monorepo plugin yaml')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    // Untracked sibling file outside <workdir>
    const siblingLog = join(fixture.workspace, 'packages', 'other', 'build.log')
    writeFileSync(siblingLog, 'build log line\n', 'utf8')

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-commit-mono-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': './packages/my-plugin/',
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs.changed).toBe('true')
    expect(res.outputs.committed).toBe('true')

    const sha = res.outputs['commit-sha']
    const changedPaths = runGit(
      ['--git-dir', fixture.bareDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', sha],
      fixture.workspace,
    )
      .trim()
      .split('\n')
      .filter(Boolean)

    expect(changedPaths.length).toBeGreaterThan(0)
    for (const p of changedPaths) {
      expect(p.startsWith('packages/my-plugin/')).toBe(true)
    }
    expect(changedPaths).not.toContain('packages/other/build.log')

    const lsTree = runGit(['--git-dir', fixture.bareDir, 'ls-tree', '-r', sha], fixture.workspace)
      .trim()
      .split('\n')
    const modeMap = new Map<string, string>()
    for (const line of lsTree) {
      const [meta, path] = line.split('\t')
      modeMap.set(path, meta.split(' ')[0])
    }
    expect(modeMap.get('packages/my-plugin/hooks/everyharness/session-start')).toBe('100755')
    expect(modeMap.get('packages/my-plugin/hooks/everyharness/run-hook.cmd')).toBe('100755')
    expect(modeMap.has('packages/other/build.log')).toBe(false)

    expect(existsSync(siblingLog)).toBe(true)
    expect(runGit(['status', '--porcelain', '--', 'packages/other/build.log'], fixture.workspace).trim()).toBe(
      '?? packages/other/build.log',
    )
  })

  it('rejects pre-staged index anywhere in repo before writing', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x', subDir: 'packages/my-plugin' })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Stale',
      ),
    )
    runGit(['add', 'packages/my-plugin/everyharness.yaml'], fixture.workspace)
    const headBefore = gitCommitAsTestUser(fixture.workspace, 'edit yaml')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    writeFileSync(join(fixture.workspace, 'unrelated.txt'), 'staged stray\n')
    runGit(['add', 'unrelated.txt'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-staged-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
      },
    })

    expect(res.exitCode).toBe(1)
    expect(res.outputs.committed).toBe('false')
    expect(res.outputs['commit-sha']).toBe('')
    expect(streams.getStdout()).toContain('::error')
    expect(streams.getStdout()).toContain('unrelated.txt')
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      headBefore,
    )
  })

  it('rejects untracked and modified files inside workdir before writing', async () => {
    // Untracked file inside <workdir>
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x', subDir: 'packages/my-plugin' })
      writeFileSync(join(fixture.workdir, 'stray.txt'), 'untracked inside workdir\n')

      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-dirty-workdir-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
          'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
        },
      })

      expect(res.exitCode).toBe(1)
      expect(res.outputs.committed).toBe('false')
      expect(streams.getStdout()).toContain('::error')
      expect(streams.getStdout()).toContain('stray.txt')
    }

    // Tracked modified file inside <workdir> (e.g. dirty README.md)
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x', subDir: 'packages/my-plugin' })
      writeFileSync(join(fixture.workdir, 'README.md'), '# dirty readme edit\n')

      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-dirty-readme-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
          'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
        },
      })

      expect(res.exitCode).toBe(1)
      expect(res.outputs.committed).toBe('false')
      expect(streams.getStdout()).toContain('::error')
      expect(streams.getStdout()).toContain('README.md')
    }
  })

  it('refuses pull_request_target in mode: commit', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-prt-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'pull_request_target',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(1)
    expect(res.outputs.committed).toBe('false')
    expect(streams.getStdout()).toContain('::error')
    expect(streams.getStdout()).toContain('pull_request_target')
    expect(npm.readCalls()).toEqual([])
  })

  it('falls back to check mode on fork pull_request and merge_group', async () => {
    for (const evt of ['fork_pr', 'merge_group'] as const) {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const yamlPath = join(fixture.workdir, 'everyharness.yaml')
      writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
      runGit(['add', 'everyharness.yaml'], fixture.workspace)
      const headBefore = gitCommitAsTestUser(fixture.workspace, 'stale config')
      runGit(['push', 'origin', 'feat/x'], fixture.workspace)

      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir(`eh-${evt}-`)
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()
      const eventPath = writeEventPayload(tempRoot, {
        pull_request: { head: { repo: { full_name: 'fork-user/repo' } } },
      })

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: evt === 'fork_pr' ? 'pull_request' : 'merge_group',
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_HEAD_REF: 'feat/x',
          ...(evt === 'fork_pr' ? { GITHUB_EVENT_PATH: eventPath } : {}),
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode, evt).toBe(3)
      expect(res.outputs.changed, evt).toBe('true')
      expect(res.outputs.committed, evt).toBe('false')
      expect(res.outputs['commit-sha'], evt).toBe('')
      expect(streams.getStdout(), evt).toContain('::notice::')
      expect(existsSync(join(fixture.workdir, 'GEMINI.md')), evt).toBe(true)
      expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
        headBefore,
      )
    }
  })

  it('falls back to check mode on pull_request in mode: commit when GITHUB_EVENT_PATH is unset', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    const headBefore = gitCommitAsTestUser(fixture.workspace, 'stale config')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-pr-no-event-path-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_HEAD_REF: 'feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(3)
    expect(res.outputs.changed).toBe('true')
    expect(res.outputs.committed).toBe('false')
    expect(res.outputs['commit-sha']).toBe('')
    expect(streams.getStdout()).toContain('::notice::Read-only event context; falling back to check mode')
    expect(existsSync(join(fixture.workdir, 'GEMINI.md'))).toBe(true)
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      headBefore,
    )
  })

  it('commits and pushes on same-repo pull_request', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Same-repo PR description',
      ),
    )
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'edit on same-repo PR')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-samerepo-pr-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()
    const eventPath = writeEventPayload(tempRoot, {
      pull_request: { head: { repo: { full_name: 'owner/repo' } } },
    })

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_HEAD_REF: 'feat/x',
        GITHUB_EVENT_PATH: eventPath,
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs.committed).toBe('true')
    expect(res.outputs['commit-sha']).toMatch(/^[0-9a-f]{40}$/)
  })

  it('rejects detached HEAD and branch mismatches on push and pull_request', async () => {
    // 1. detached HEAD -> exit 1
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      runGit(['checkout', '--detach', 'HEAD'], fixture.workspace)
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-detached-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(1)
      expect(res.outputs.committed).toBe('false')
      expect(streams.getStdout()).toContain('::error')
    }

    // 2. branch mismatch on push -> exit 1 naming both branches
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-branch-mismatch-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/other',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(1)
      expect(res.outputs.committed).toBe('false')
      expect(streams.getStdout()).toContain('feat/x')
      expect(streams.getStdout()).toContain('other')
    }

    // 3. branch mismatch on same-repo pull_request -> exit 1 naming both branches
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-pr-branch-mismatch-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()
      const eventPath = writeEventPayload(tempRoot, {
        pull_request: { head: { repo: { full_name: 'owner/repo' } } },
      })

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_HEAD_REF: 'other-pr-branch',
          GITHUB_EVENT_PATH: eventPath,
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(1)
      expect(res.outputs.committed).toBe('false')
      expect(streams.getStdout()).toContain('feat/x')
      expect(streams.getStdout()).toContain('other-pr-branch')
    }
  })

  it('blocks hand-edited drift under drift=fail (with --dir when nested) and regenerates by default (drift="" -> overwrite) and under drift=overwrite', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x', subDir: 'packages/my-plugin' })
    const claudePluginPath = join(fixture.workdir, '.claude-plugin', 'plugin.json')
    const handEdited = readFileSync(claudePluginPath, 'utf8').replace('kitchen-sink', 'hand-edited-name')
    writeFileSync(claudePluginPath, handEdited)
    runGit(['add', 'packages/my-plugin/.claude-plugin/plugin.json'], fixture.workspace)
    const driftSha = gitCommitAsTestUser(fixture.workspace, 'hand edit generated file')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-drift-')
    const outFail = join(tempRoot, 'out-fail.txt')
    const summaryFail = join(tempRoot, 'summary-fail.md')
    const streamsFail = makeMemoryStreams()

    const resFail = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streamsFail.stdout,
      stderr: streamsFail.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFail,
        GITHUB_STEP_SUMMARY: summaryFail,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_DRIFT: 'fail',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
      },
    })

    expect(resFail.exitCode).toBe(3)
    expect(resFail.outputs.changed).toBe('true')
    expect(resFail.outputs.committed).toBe('false')
    expect(readFileSync(claudePluginPath, 'utf8')).toBe(handEdited)
    expect(streamsFail.getStdout()).toContain('drift: overwrite')
    expect(streamsFail.getStdout()).toContain('npx everyharness@1.1.0 generate --dir packages/my-plugin')
    expect(readFileSync(summaryFail, 'utf8')).toContain('drift: overwrite')
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      driftSha,
    )

    // Default drift='' in mode: commit resolves to 'overwrite' and commits over hand-edited manifest-tracked files
    const outDefaultOverwrite = join(tempRoot, 'out-default-overwrite.txt')
    const streamsDefaultOverwrite = makeMemoryStreams()
    const resDefaultOverwrite = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streamsDefaultOverwrite.stdout,
      stderr: streamsDefaultOverwrite.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outDefaultOverwrite,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
      },
    })

    expect(resDefaultOverwrite.exitCode).toBe(0)
    expect(resDefaultOverwrite.outputs.changed).toBe('true')
    expect(resDefaultOverwrite.outputs.committed).toBe('true')
    expect(streamsDefaultOverwrite.getStdout()).toContain('::notice::')
    expect(readFileSync(claudePluginPath, 'utf8')).toContain('"name": "kitchen-sink"')
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      resDefaultOverwrite.outputs['commit-sha'],
    )
  })

  it('fails exitCode 1 on unowned conflicting files even with drift=overwrite (never --force)', async () => {
    const fixture = createGitPluginWithBareRemote({
      branch: 'feat/x',
      mutateBeforeGenerate: (workdir) => {
        const y = join(workdir, 'everyharness.yaml')
        writeFileSync(y, readFileSync(y, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
      },
    })
    writeFileSync(join(fixture.workdir, 'GEMINI.md'), '# hand authored user doc\n')
    const y = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(y, readFileSync(y, 'utf8').replace('  exclude: [gemini]\n', ''))
    runGit(['add', 'GEMINI.md', 'everyharness.yaml'], fixture.workspace)
    const headBefore = gitCommitAsTestUser(fixture.workspace, 'add unowned GEMINI.md and enable gemini')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-unowned-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_DRIFT: 'overwrite',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(1)
    expect(res.outputs.committed).toBe('false')
    expect(streams.getStdout()).toContain('::error')
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      headBefore,
    )
  })

  it('bootstraps first-time generation when no manifest exists yet', async () => {
    const fixture = createGitPluginWithBareRemote({
      branch: 'feat/x',
      generateInitial: false,
    })

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-bootstrap-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs.changed).toBe('true')
    expect(res.outputs.committed).toBe('true')
    expect(existsSync(join(fixture.workdir, MANIFEST_PATH))).toBe(true)
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      res.outputs['commit-sha'],
    )
  })

  it('repairs pre-existing schema errors on valid config and aborts exitCode 2 when schema errors persist', async () => {
    // 1. Schema error in everyharness.yaml causes post-generate check to abort with exit 2 before staging
    {
      const fixture = createGitPluginWithBareRemote({
        branch: 'feat/x',
        mutateBeforeGenerate: (workdir) => {
          const y = join(workdir, 'everyharness.yaml')
          writeFileSync(y, readFileSync(y, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
        },
      })

      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-schema-commit-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(2)
      expect(res.outputs.committed).toBe('false')
      expect(res.outputs['commit-sha']).toBe('')
      expect(streams.getStdout()).toContain('.claude-plugin/plugin.json')
      expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
        fixture.initialSha,
      )
    }

    // 2. Pre-generate validate exit 2 (schema error with no drift) is repaired by regeneration
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const pluginJsonRel = '.claude-plugin/plugin.json'
      const pluginJsonAbs = join(fixture.workdir, pluginJsonRel)
      const brokenObj = JSON.parse(readFileSync(pluginJsonAbs, 'utf8')) as Record<string, unknown>
      brokenObj.name = null
      const brokenText = JSON.stringify(brokenObj, null, 2) + '\n'
      writeFileSync(pluginJsonAbs, brokenText)
      const manifestAbs = join(fixture.workdir, MANIFEST_PATH)
      const manifest = JSON.parse(readFileSync(manifestAbs, 'utf8')) as {
        files: Record<string, { sha256: string }>
      }
      const { createHash } = await import('node:crypto')
      manifest.files[pluginJsonRel].sha256 = createHash('sha256').update(brokenText).digest('hex')
      writeFileSync(manifestAbs, JSON.stringify(manifest, null, 2) + '\n')
      runGit(['add', pluginJsonRel, MANIFEST_PATH], fixture.workspace)
      gitCommitAsTestUser(fixture.workspace, 'schema error matching manifest')
      runGit(['push', 'origin', 'feat/x'], fixture.workspace)

      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-schema-repair-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(0)
      expect(res.outputs.committed).toBe('true')
      expect(JSON.parse(readFileSync(pluginJsonAbs, 'utf8')).name).toBe('kitchen-sink')
    }
  })

  it('propagates exitCode 3 when release.files disagree during bump --check', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    writeFileSync(join(fixture.workdir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    runGit(['add', 'release.json'], fixture.workspace)
    const headBefore = gitCommitAsTestUser(fixture.workspace, 'mismatch release.json')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-bump-commit-')
    const outFile = join(tempRoot, 'out.txt')
    const summaryFile = join(tempRoot, 'summary.md')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(3)
    expect(res.outputs.changed).toBe('true')
    expect(res.outputs.committed).toBe('false')
    expect(streams.getStdout()).toContain('::error')
    expect(streams.getStdout()).toContain('npx everyharness@1.1.0 bump <version>')
    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary).toContain('- **Remediation:** Run `npx everyharness@1.1.0 bump <version>`')
    expect(summary).not.toContain('npx everyharness@1.1.0 generate')
    expect(summary).not.toContain('everyharness generate')
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      headBefore,
    )
  })

  it('rejects push via --force-with-lease when bare remote advances mid-run', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const secondClone = makeTempDir('eh-second-clone-')
    runGit(['clone', '--branch', 'feat/x', fixture.bareDir, secondClone], secondClone)

    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Race test',
      ),
    )
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'stale change')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    runGit(['pull', 'origin', 'feat/x'], secondClone)
    writeFileSync(join(secondClone, 'concurrent.txt'), 'concurrent push\n')
    runGit(['add', 'concurrent.txt'], secondClone)
    const concurrentSha = gitCommitAsTestUser(secondClone, 'concurrent commit')

    const prePushHook = join(fixture.workspace, '.git', 'hooks', 'pre-push')
    writeFileSync(
      prePushHook,
      `#!/bin/sh\ngit -C "${secondClone}" push origin feat/x >/dev/null 2>&1\n`,
    )
    chmodSync(prePushHook, 0o755)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-lease-adv-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(1)
    expect(res.outputs.committed).toBe('false')
    expect(res.outputs['commit-sha']).toBe('')
    expect(parseGithubOutputs(outFile).committed).toBe('false')
    expect(parseGithubOutputs(outFile)['commit-sha']).toBe('')
    expect(streams.getStdout()).toContain('::error')
    expect(streams.getStdout()).toMatch(/concurrent|lease|actions\/checkout/i)
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      concurrentSha,
    )
  })

  it('rejects push via --force-with-lease when bare remote rewinds mid-run', async () => {
    const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Rewind test',
      ),
    )
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'stale change')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const prePushHook = join(fixture.workspace, '.git', 'hooks', 'pre-push')
    writeFileSync(
      prePushHook,
      `#!/bin/sh\ngit --git-dir="${fixture.bareDir}" update-ref refs/heads/feat/x "${fixture.initialSha}"\n`,
    )
    chmodSync(prePushHook, 0o755)

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-lease-rew-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(1)
    expect(res.outputs.committed).toBe('false')
    expect(res.outputs['commit-sha']).toBe('')
    expect(streams.getStdout()).toContain('::error')
    expect(runGit(['--git-dir', fixture.bareDir, 'rev-parse', 'refs/heads/feat/x'], fixture.workspace).trim()).toBe(
      fixture.initialSha,
    )
  })

  it('skips git ls-tree when bootstrap: none yields zero executable manifest entries', async () => {
    const fixture = createGitPluginWithBareRemote({
      branch: 'feat/x',
      mutateBeforeGenerate: (workdir) => {
        const y = join(workdir, 'everyharness.yaml')
        writeFileSync(
          y,
          readFileSync(y, 'utf8').replace('bootstrap:\n  skill: using-kitchen-sink', 'bootstrap: none'),
        )
      },
    })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: No-exec description update',
      ),
    )
    runGit(['add', 'everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'edit yaml with bootstrap: none')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const gitShim = createForwardingGitShim()
    const tempRoot = makeTempDir('eh-no-exec-ls-tree-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${gitShim.binDir}:${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs.committed).toBe('true')
    const manifest = JSON.parse(readFileSync(join(fixture.workdir, MANIFEST_PATH), 'utf8')) as {
      files: Record<string, { executable?: boolean }>
    }
    expect(Object.values(manifest.files).some((e) => e?.executable === true)).toBe(false)
    const lsTreeCalls = gitShim.readCalls().filter((c) => c.args.includes('ls-tree'))
    expect(lsTreeCalls).toEqual([])
  })

  it('scopes git ls-tree to executable paths with --literal-pathspecs and handles >1 MiB runGit output', async () => {
    const fixture = createGitPluginWithBareRemote({
      branch: 'feat/x',
      subDir: 'packages/my-plugin',
    })
    const yamlPath = join(fixture.workdir, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        'description: Fixture plugin exercising every component type',
        'description: Scoped ls-tree and large git output',
      ),
    )
    runGit(['add', 'packages/my-plugin/everyharness.yaml'], fixture.workspace)
    gitCommitAsTestUser(fixture.workspace, 'edit monorepo yaml')
    runGit(['push', 'origin', 'feat/x'], fixture.workspace)

    const npm = createOfflineNpmShim()
    const gitShim = createForwardingGitShim({ extraStdoutOnCommitBytes: Math.trunc(1.5 * 1024 * 1024) })
    const tempRoot = makeTempDir('eh-scoped-ls-tree-')
    const outFile = join(tempRoot, 'out.txt')
    const streams = makeMemoryStreams()

    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${gitShim.binDir}:${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: fixture.workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/feat/x',
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'source',
        'INPUT_WORKING-DIRECTORY': './packages/my-plugin/',
      },
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs.committed).toBe('true')
    const lsTreeCalls = gitShim.readCalls().filter((c) => c.args.includes('ls-tree'))
    expect(lsTreeCalls).toHaveLength(1)
    expect(lsTreeCalls[0].args).toEqual([
      '--literal-pathspecs',
      'ls-tree',
      '-r',
      '-z',
      'HEAD',
      '--',
      'packages/my-plugin/hooks/everyharness/run-hook.cmd',
      'packages/my-plugin/hooks/everyharness/session-start',
    ])

    const statusCalls = gitShim.readCalls().filter((c) => c.args.includes('status'))
    expect(statusCalls.length).toBeGreaterThan(0)
    expect(statusCalls[0].args[0]).toBe('--literal-pathspecs')

    const addCalls = gitShim.readCalls().filter((c) => c.args.includes('add'))
    expect(addCalls.length).toBeGreaterThan(0)
    expect(addCalls[0].args[0]).toBe('--literal-pathspecs')
  })

  it('rejects disallowed write events in mode: commit and binds workflow_dispatch GITHUB_REF', async () => {
    for (const evt of ['workflow_run', 'schedule', 'issue_comment', '']) {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-evt-deny-')
      const outFile = join(tempRoot, 'out.txt')
      const summaryFile = join(tempRoot, 'summary.md')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_EVENT_NAME: evt,
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode, evt || 'empty').toBe(1)
      expect(res.outputs.committed, evt || 'empty').toBe('false')
      expect(streams.getStdout(), evt || 'empty').toContain('::error')
      expect(readFileSync(summaryFile, 'utf8'), evt || 'empty').toContain('Failed')
    }

    // workflow_dispatch with mismatched GITHUB_REF is rejected
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-wd-mismatch-')
      const outFile = join(tempRoot, 'out.txt')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_REF: 'refs/heads/other-branch',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(1)
      expect(res.outputs.committed).toBe('false')
      expect(streams.getStdout()).toContain('feat/x')
      expect(streams.getStdout()).toContain('other-branch')
    }

    // workflow_dispatch with matching GITHUB_REF succeeds
    {
      const fixture = createGitPluginWithBareRemote({ branch: 'feat/x' })
      const yamlPath = join(fixture.workdir, 'everyharness.yaml')
      writeFileSync(
        yamlPath,
        readFileSync(yamlPath, 'utf8').replace(
          'description: Fixture plugin exercising every component type',
          'description: Workflow dispatch commit',
        ),
      )
      runGit(['add', 'everyharness.yaml'], fixture.workspace)
      gitCommitAsTestUser(fixture.workspace, 'stale for workflow_dispatch')
      runGit(['push', 'origin', 'feat/x'], fixture.workspace)

      const npm = createOfflineNpmShim()
      const tempRoot = makeTempDir('eh-wd-ok-')
      const outFile = join(tempRoot, 'out.txt')
      const summaryFile = join(tempRoot, 'summary.md')
      const streams = makeMemoryStreams()

      const res = await runAction({
        platform: 'linux',
        actionRoot: REPO_ROOT,
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: {
          PATH: `${npm.binDir}:${process.env.PATH}`,
          RUNNER_TEMP: tempRoot,
          GITHUB_WORKSPACE: fixture.workspace,
          GITHUB_OUTPUT: outFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_REF: 'refs/heads/feat/x',
          INPUT_MODE: 'commit',
          INPUT_VERSION: 'source',
        },
      })

      expect(res.exitCode).toBe(0)
      expect(res.outputs.committed).toBe('true')
      expect(res.outputs['commit-sha']).toMatch(/^[0-9a-f]{40}$/)
    }
  })

  it('writes failure summary on unexpected throw in outer catch block and omits Warnings <details> when zero warnings exist', async () => {
    const { workspace } = createCleanGeneratedRepo()
    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-outer-catch-')
    const outFile = join(tempRoot, 'out.txt')
    const summaryFile = join(tempRoot, 'summary.md')
    const streams = makeMemoryStreams()

    // version: manifest with missing manifest throws inside resolveCli -> outer catch
    rmSync(join(workspace, MANIFEST_PATH))
    const res = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: {
        PATH: `${npm.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_MODE: 'commit',
        INPUT_VERSION: 'manifest',
      },
    })

    expect(res.exitCode).toBe(1)
    expect(streams.getStdout()).toContain('::error')
    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary).toContain('### everyharness commit')
    expect(summary).toContain('Failed')
    expect(summary).toContain(MANIFEST_PATH)

    // Failure with zero warnings must omit <details> / Warnings section
    const { workspace: wsNoWarn } = createCleanGeneratedRepo()
    const npmNoWarn = createOfflineNpmShim({
      installedVersion: '1.1.0',
      customCliScript: `
process.stderr.write("drift: GEMINI.md was modified after generation (regenerate, or move the change into harnesses.<name>.manifest)\\n")
process.exit(3)
`,
    })
    const summaryNoWarn = join(tempRoot, 'summary-nowarn.md')
    const streamsNoWarn = makeMemoryStreams()
    const resNoWarn = await runAction({
      platform: 'linux',
      actionRoot: REPO_ROOT,
      stdout: streamsNoWarn.stdout,
      stderr: streamsNoWarn.stderr,
      env: {
        PATH: `${npmNoWarn.binDir}:${process.env.PATH}`,
        RUNNER_TEMP: tempRoot,
        GITHUB_WORKSPACE: wsNoWarn,
        GITHUB_OUTPUT: join(tempRoot, 'out-nowarn.txt'),
        GITHUB_STEP_SUMMARY: summaryNoWarn,
        INPUT_MODE: 'check',
        INPUT_VERSION: '1.1.0',
      },
    })
    expect(resNoWarn.exitCode).toBe(3)
    const noWarnText = readFileSync(summaryNoWarn, 'utf8')
    expect(noWarnText).toContain('#### Diagnostics')
    expect(noWarnText).toContain('drift: GEMINI.md')
    expect(noWarnText).not.toContain('<details>')
    expect(noWarnText).not.toContain('Warnings (')
  })
})
