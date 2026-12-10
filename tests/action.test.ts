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
}

interface FakeNpmHandle {
  binDir: string
  logPath: string
  readCalls: () => Array<{ args: string[]; cwd: string }>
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
appendFileSync(LOG_PATH, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')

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
        .map((line) => JSON.parse(line) as { args: string[]; cwd: string })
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

  it('default version="" falls back to source build on top-level E404/ETARGET and does NOT fall back on E500, network error, scoped E404, or transitive E404', async () => {
    for (const mode of ['e404', 'e404-tarball', 'etarget'] as const) {
      const { workspace } = createCleanGeneratedRepo()
      const npm = createOfflineNpmShim({ installMode: mode })
      const tempRoot = makeTempDir('eh-fb-')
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
          INPUT_VERSION: '',
        },
      })

      expect(res.exitCode, mode).toBe(0)
      expect(res.outputs['resolved-version'], mode).toBe('source@1.1.0')
      expect(streams.getStdout(), mode).toContain('::notice::')
      const ciCall = npm.readCalls().find((c) => c.args[0] === 'ci')
      expect(ciCall, mode).toBeDefined()
      expect(ciCall!.args).toContain('--ignore-scripts')
      expect(ciCall!.args).toContain('--no-audit')
      expect(ciCall!.args).toContain('--no-fund')
    }

    for (const failMode of ['e500', 'network', 'transitive-e404', 'e404-scoped-other'] as const) {
      const { workspace } = createCleanGeneratedRepo()
      const npm = createOfflineNpmShim({ installMode: failMode })
      const tempRoot = makeTempDir('eh-nofb-')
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
          INPUT_VERSION: '',
        },
      })

      expect(res.exitCode, failMode).toBe(1)
      expect(res.outputs['resolved-version'], failMode).toBe('')
      expect(npm.readCalls().some((c) => c.args[0] === 'ci'), failMode).toBe(false)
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
    expect(parsed.inputs.drift.default).toBe('fail')
    expect(parsed.inputs['working-directory'].default).toBe('.')
    expect(parsed.inputs['commit-message'].default).toBe('chore: regenerate everyharness files')
    expect(Object.keys(parsed.outputs).sort()).toEqual([
      'changed',
      'commit-sha',
      'committed',
      'resolved-version',
    ])
  })

  it('emits ::error on file=README.md (not "README.md install section") when README.md install markers are stale', async () => {
    const { workspace, workdir } = createCleanGeneratedRepo('packages/my-plugin')
    writeFileSync(
      join(workdir, 'README.md'),
      '# kitchen-sink\n\n<!-- everyharness:install:start -->\nstale install content\n<!-- everyharness:install:end -->\n',
    )

    const npm = createOfflineNpmShim()
    const tempRoot = makeTempDir('eh-readme-stale-')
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
        'INPUT_WORKING-DIRECTORY': 'packages/my-plugin',
      },
    })

    expect(result.exitCode).toBe(3)
    expect(result.outputs.changed).toBe('true')
    const out = streams.getStdout()
    expect(out).toContain('::error file=packages/my-plugin/README.md,title=Outdated README install section::')
    expect(out).not.toContain('README.md install section,')
  })
})
