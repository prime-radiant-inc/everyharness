import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAction } from '../action/lib.mjs'
import { generate } from '../src/generate.js'

const REPO_ROOT = process.cwd()
const tempDirs: string[] = []

function makeTempDir(prefix = 'eh-act-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function createFakeNpm(opts: { version?: string; installExit?: number } = {}) {
  const root = makeTempDir('eh-npm-')
  const binDir = join(root, 'bin')
  const logPath = join(root, 'specs.log')
  mkdirSync(binDir, { recursive: true })
  const shimJs = join(root, 'npm.mjs')
  writeFileSync(
    shimJs,
    `import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
if (args[0] === '--version') { process.stdout.write('11.0.0\\n'); process.exit(0) }
if (args[0] === 'install') {
  const prefix = args[args.indexOf('--prefix') + 1]
  appendFileSync(${JSON.stringify(logPath)}, args[args.length - 1] + '\\n')
  if (${opts.installExit ?? 0} !== 0) { process.stderr.write('npm ERR! 404\\n'); process.exit(${opts.installExit ?? 0}) }
  const pkgDir = join(prefix, 'node_modules', 'everyharness')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'everyharness', version: ${JSON.stringify(opts.version ?? '1.1.0')} }))
  symlinkSync(${JSON.stringify(join(REPO_ROOT, 'dist'))}, join(pkgDir, 'dist'))
  process.exit(0)
}
process.exit(1)
`,
  )
  const npmBin = join(binDir, 'npm')
  writeFileSync(npmBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shimJs)} "$@"\n`)
  chmodSync(npmBin, 0o755)
  return {
    binDir,
    readSpecs: () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean) : []),
  }
}

function makeStale(pluginDir: string) {
  const y = join(pluginDir, 'everyharness.yaml')
  writeFileSync(y, readFileSync(y, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
}

async function invoke(
  envOverrides: Record<string, string | undefined>,
  opts: { platform?: NodeJS.Platform; npmBinDir?: string } = {},
) {
  const ioDir = makeTempDir('eh-io-')
  const outputPath = join(ioDir, 'output.txt')
  const summaryPath = join(ioDir, 'summary.md')
  const runnerTemp = join(ioDir, 'tmp')
  mkdirSync(runnerTemp, { recursive: true })
  let stdout = ''
  let stderr = ''
  const env: Record<string, string | undefined> = {
    PATH: opts.npmBinDir ? `${opts.npmBinDir}:${process.env.PATH ?? ''}` : process.env.PATH,
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: ioDir,
    ...envOverrides,
  }
  const res = await runAction({
    env,
    platform: opts.platform ?? 'linux',
    stdout: { write: (s: string) => { stdout += s; return true } },
    stderr: { write: (s: string) => { stderr += s; return true } },
  })
  const fileOutputs: Record<string, string> = {}
  if (existsSync(outputPath)) {
    for (const line of readFileSync(outputPath, 'utf8').split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (eq !== -1) fileOutputs[line.slice(0, eq)] = line.slice(eq + 1)
    }
  }
  return { ...res, stdout, stderr, fileOutputs, summary: existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8') : '' }
}

function makePluginDir(transform?: (dir: string) => void): string {
  const dir = makeTempDir()
  cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), dir, { recursive: true })
  transform?.(dir)
  return dir
}

describe('GitHub Action input validation and environment guards', () => {
  it('fails fast on win32 and still writes all 2 outputs', async () => {
    const res = await invoke({ GITHUB_WORKSPACE: makeTempDir() }, { platform: 'win32' })
    expect(res.exitCode).toBe(1)
    expect(res.stdout).toContain('::error title=Unsupported runner OS::')
    expect(res.fileOutputs).toEqual({ changed: 'false', 'resolved-version': '' })
  })

  it('rejects invalid mode, -flag version, escaping working-directory, and missing npm', async () => {
    const workspace = makeTempDir()
    const npm = createFakeNpm()

    const badMode = await invoke({ GITHUB_WORKSPACE: workspace, INPUT_MODE: 'deploy' }, { npmBinDir: npm.binDir })
    expect(badMode.exitCode).toBe(1)
    expect(badMode.stdout).toContain('Invalid mode')

    const flagVer = await invoke({ GITHUB_WORKSPACE: workspace, INPUT_VERSION: '--global' }, { npmBinDir: npm.binDir })
    expect(flagVer.exitCode).toBe(1)
    expect(flagVer.stdout).toContain('Invalid version')

    const escapeDir = await invoke({ GITHUB_WORKSPACE: workspace, 'INPUT_WORKING-DIRECTORY': '../outside' }, { npmBinDir: npm.binDir })
    expect(escapeDir.exitCode).toBe(1)
    expect(escapeDir.stdout).toContain('Invalid working-directory')

    const noNpm = await invoke({ GITHUB_WORKSPACE: workspace, PATH: makeTempDir('eh-empty-bin-') })
    expect(noNpm.exitCode).toBe(1)
    expect(noNpm.stdout).toContain('npm is required')
  })

  it('rejects CLI versions < 1.1.0 and handles npm install failures', async () => {
    const workspace = makeTempDir()
    const oldRes = await invoke({ GITHUB_WORKSPACE: workspace }, { npmBinDir: createFakeNpm({ version: '1.0.0' }).binDir })
    expect(oldRes.exitCode).toBe(1)
    expect(oldRes.stdout).toContain('requires CLI >= 1.1.0 (got 1.0.0)')
    expect(oldRes.fileOutputs['resolved-version']).toBe('1.0.0')

    const failNpm = createFakeNpm({ installExit: 1 })
    const failRes = await invoke({ GITHUB_WORKSPACE: workspace, INPUT_VERSION: '^1.1.0' }, { npmBinDir: failNpm.binDir })
    expect(failRes.exitCode).toBe(1)
    expect(failRes.stdout).toContain('CLI install failed')
    expect(failNpm.readSpecs()).toEqual(['everyharness@^1.1.0'])
  })
})

describe('GitHub Action mode=check', () => {
  it('passes cleanly on generated fixture and resolves default version and file: tarball specs', async () => {
    const dir = makePluginDir((d) => generate(d))
    const npm = createFakeNpm()

    const clean = await invoke({ GITHUB_WORKSPACE: dir }, { npmBinDir: npm.binDir })
    expect(clean.exitCode).toBe(0)
    expect(clean.fileOutputs).toEqual({ changed: 'false', 'resolved-version': '1.1.0' })
    expect(clean.summary).toContain('passed')
    expect(npm.readSpecs()).toEqual(['everyharness@1.1.0'])

    const tarballRes = await invoke({ GITHUB_WORKSPACE: dir, INPUT_VERSION: 'file:/tmp/everyharness-1.1.0.tgz' }, { npmBinDir: npm.binDir })
    expect(tarballRes.exitCode).toBe(0)
    expect(npm.readSpecs()).toEqual(['everyharness@1.1.0', 'file:/tmp/everyharness-1.1.0.tgz'])
  })

  it('exits 3 with ::error annotations on stale edits and release.json mismatch, and exits 2 on schema error', async () => {
    const npm = createFakeNpm()
    const stale = await invoke({ GITHUB_WORKSPACE: makePluginDir((d) => { generate(d); makeStale(d) }) }, { npmBinDir: npm.binDir })
    expect(stale.exitCode).toBe(3)
    expect(stale.fileOutputs.changed).toBe('true')
    expect(stale.stdout).toContain('::error file=everyharness.yaml,title=Stale generated files::')
    expect(stale.stderr).toContain('::stop-commands::')

    const bumpRes = await invoke(
      { GITHUB_WORKSPACE: makePluginDir((d) => { generate(d); writeFileSync(join(d, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n') }) },
      { npmBinDir: npm.binDir },
    )
    expect(bumpRes.exitCode).toBe(3)
    expect(bumpRes.fileOutputs.changed).toBe('true')
    expect(bumpRes.stdout).toContain('::error file=release.json,title=Version mismatch::')

    const dirSchema = makePluginDir((d) => {
      const y = join(d, 'everyharness.yaml')
      writeFileSync(y, readFileSync(y, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
      generate(d)
    })
    const schemaRes = await invoke({ GITHUB_WORKSPACE: dirSchema }, { npmBinDir: npm.binDir })
    expect(schemaRes.exitCode).toBe(2)
    expect(schemaRes.fileOutputs.changed).toBe('false')
    expect(schemaRes.stdout).toContain('::error file=.claude-plugin/plugin.json,title=Schema validation error::')
  })

  it('executes action/run.mjs directly as a subprocess entrypoint', () => {
    const dir = makePluginDir((d) => generate(d))
    const npm = createFakeNpm()
    const outPath = join(makeTempDir(), 'out.txt')
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'action', 'run.mjs')], {
      cwd: dir,
      env: { ...process.env, GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: outPath, PATH: `${npm.binDir}:${process.env.PATH}` },
      encoding: 'utf8',
    })
    expect(res.status).toBe(0)
    expect(readFileSync(outPath, 'utf8')).toContain('resolved-version=1.1.0')
  })
})
