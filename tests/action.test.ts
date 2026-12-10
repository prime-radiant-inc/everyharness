import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAction } from '../action/lib.mjs'
import { generate } from '../src/generate.js'
import { MANIFEST_PATH } from '../src/manifest.js'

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

const gitEnv = (home: string) => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: home,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
})

const git = (cwd: string, args: string[], home: string) =>
  execFileSync('git', args, { cwd, env: gitEnv(home), encoding: 'utf8' }).trim()

function makeStale(pluginDir: string) {
  const y = join(pluginDir, 'everyharness.yaml')
  writeFileSync(y, readFileSync(y, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
}

function createRepoFixture(opts: { subdir?: string; stale?: boolean } = {}) {
  const home = makeTempDir('eh-home-')
  const bare = makeTempDir('eh-bare-')
  const repo = makeTempDir('eh-repo-')
  execFileSync('git', ['init', '--bare', bare], { env: gitEnv(home), stdio: 'ignore' })
  git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main'], home)
  git(repo, ['init', '-b', 'main'], home)
  git(repo, ['remote', 'add', 'origin', bare], home)
  const pluginDir = opts.subdir ? join(repo, opts.subdir) : repo
  mkdirSync(pluginDir, { recursive: true })
  cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), pluginDir, { recursive: true })
  generate(pluginDir)
  git(repo, ['add', '-A'], home)
  git(repo, ['commit', '-m', 'initial'], home)
  if (opts.stale) {
    makeStale(pluginDir)
    git(repo, ['add', '-A'], home)
    git(repo, ['commit', '-m', 'stale'], home)
  }
  git(repo, ['push', '-u', 'origin', 'main'], home)
  return { home, bare, repo, pluginDir, headSha: git(repo, ['rev-parse', 'HEAD'], home) }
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
  it('fails fast on win32 and still writes all 4 outputs', async () => {
    const res = await invoke({ GITHUB_WORKSPACE: makeTempDir() }, { platform: 'win32' })
    expect(res.exitCode).toBe(1)
    expect(res.stdout).toContain('::error title=Unsupported runner OS::')
    expect(res.fileOutputs).toEqual({ changed: 'false', committed: 'false', 'commit-sha': '', 'resolved-version': '' })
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
    expect(clean.fileOutputs).toEqual({ changed: 'false', committed: 'false', 'commit-sha': '', 'resolved-version': '1.1.0' })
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

describe('GitHub Action mode=commit', () => {
  it('regenerates, pushes to bare remote, and is idempotent on second run', async () => {
    const { home, bare, repo } = createRepoFixture({ stale: true })
    const npm = createFakeNpm()
    const base = { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }

    const first = await invoke({ ...base, 'INPUT_COMMIT-MESSAGE': 'ci: regen' }, { npmBinDir: npm.binDir })
    expect(first.exitCode).toBe(0)
    expect(first.fileOutputs).toMatchObject({ changed: 'true', committed: 'true' })
    expect(first.fileOutputs['commit-sha']).toMatch(/^[0-9a-f]{40}$/)
    expect(git(bare, ['rev-parse', 'refs/heads/main'], home)).toBe(first.fileOutputs['commit-sha'])
    expect(git(repo, ['log', '-1', '--format=%s:%an:%ae'], home)).toBe(
      'ci: regen:github-actions[bot]:41898282+github-actions[bot]@users.noreply.github.com',
    )

    const second = await invoke(base, { npmBinDir: npm.binDir })
    expect(second.exitCode).toBe(0)
    expect(second.fileOutputs).toMatchObject({ changed: 'false', committed: 'false', 'commit-sha': '' })
  })

  it('stages pruned files and handles monorepo subdirectories with untouched sibling untracked files', async () => {
    const { home, bare, repo, pluginDir } = createRepoFixture({ subdir: 'packages/my-plugin', stale: true })
    writeFileSync(join(repo, 'untracked-root-note.txt'), 'leave me untracked\n')
    const npm = createFakeNpm()
    const res = await invoke(
      { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', 'INPUT_WORKING-DIRECTORY': 'packages/my-plugin', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' },
      { npmBinDir: npm.binDir },
    )
    expect(res.exitCode).toBe(0)
    expect(res.fileOutputs.committed).toBe('true')
    expect(existsSync(join(pluginDir, 'GEMINI.md'))).toBe(false)
    expect(existsSync(join(repo, 'untracked-root-note.txt'))).toBe(true)
    const tree = git(bare, ['ls-tree', '-r', '--name-only', 'refs/heads/main'], home)
    expect(tree).not.toContain('packages/my-plugin/GEMINI.md')
    expect(tree).not.toContain('untracked-root-note.txt')
    expect(tree).toContain(`packages/my-plugin/${MANIFEST_PATH}`)
  })

  it('aborts commit before staging when post-generate check fails (e.g. release.json mismatch)', async () => {
    const { home, bare, repo } = createRepoFixture()
    writeFileSync(join(repo, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    writeFileSync(join(repo, 'GEMINI.md'), 'drifted\n')
    git(repo, ['add', '-A'], home)
    git(repo, ['commit', '-m', 'mismatch release.json'], home)
    git(repo, ['push', 'origin', 'main'], home)
    const pushedSha = git(repo, ['rev-parse', 'HEAD'], home)

    const res = await invoke(
      { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
      { npmBinDir: createFakeNpm().binDir },
    )
    expect(res.exitCode).toBe(3)
    expect(res.fileOutputs).toMatchObject({ committed: 'false', changed: 'true' })
    expect(res.stdout).toContain('::error file=release.json,title=Version mismatch::')
    expect(git(bare, ['rev-parse', 'refs/heads/main'], home)).toBe(pushedSha)
  })

  it('refuses dirty index, dirty workdir, unsafe events, and branch mismatches', async () => {
    const { home, repo } = createRepoFixture({ stale: true })
    const npm = createFakeNpm()
    const base = { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit' }

    expect((await invoke({ ...base, GITHUB_EVENT_NAME: 'pull_request_target' }, { npmBinDir: npm.binDir })).exitCode).toBe(1)
    expect((await invoke({ ...base, GITHUB_EVENT_NAME: 'schedule' }, { npmBinDir: npm.binDir })).stdout).toContain('Unsupported event')
    expect((await invoke({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/other' }, { npmBinDir: npm.binDir })).stdout).toContain('Branch mismatch')

    writeFileSync(join(repo, 'untracked.txt'), 'dirty\n')
    expect((await invoke({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }, { npmBinDir: npm.binDir })).stdout).toContain('Dirty working directory')

    git(repo, ['add', 'untracked.txt'], home)
    expect((await invoke({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }, { npmBinDir: npm.binDir })).stdout).toContain('Dirty git index')
  })

  it('falls back to check mode on fork PR and merge_group, and allows same-repo pull_request', async () => {
    const { home, bare, repo } = createRepoFixture({ stale: true })
    const beforeRemote = git(bare, ['rev-parse', 'refs/heads/main'], home)
    const npm = createFakeNpm()

    const mg = await invoke({ HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', GITHUB_EVENT_NAME: 'merge_group' }, { npmBinDir: npm.binDir })
    expect(mg.exitCode).toBe(3)
    expect(mg.fileOutputs).toMatchObject({ changed: 'true', committed: 'false' })
    expect(mg.stdout).toContain('::notice::Read-only event context; falling back to check mode')

    const forkPayload = join(makeTempDir(), 'fork.json')
    writeFileSync(forkPayload, JSON.stringify({ pull_request: { head: { repo: { full_name: 'fork/repo' } } } }))
    const fork = await invoke(
      { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/repo', GITHUB_EVENT_PATH: forkPayload },
      { npmBinDir: npm.binDir },
    )
    expect(fork.exitCode).toBe(3)
    expect(fork.fileOutputs.committed).toBe('false')
    expect(git(bare, ['rev-parse', 'refs/heads/main'], home)).toBe(beforeRemote)

    const samePayload = join(makeTempDir(), 'same.json')
    writeFileSync(samePayload, JSON.stringify({ pull_request: { head: { repo: { full_name: 'org/repo' } } } }))
    const samePr = await invoke(
      { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/repo', GITHUB_HEAD_REF: 'main', GITHUB_EVENT_PATH: samePayload },
      { npmBinDir: npm.binDir },
    )
    expect(samePr.exitCode).toBe(0)
    expect(samePr.fileOutputs.committed).toBe('true')
    expect(git(bare, ['rev-parse', 'refs/heads/main'], home)).toBe(samePr.fileOutputs['commit-sha'])
  })

  it('rejects concurrent remote advance via --force-with-lease', async () => {
    const { home, bare, repo } = createRepoFixture({ stale: true })
    const other = makeTempDir('eh-other-')
    git(other, ['clone', '-b', 'main', bare, '.'], home)
    writeFileSync(join(other, 'concurrent.txt'), 'concurrent push\n')
    git(other, ['add', 'concurrent.txt'], home)
    git(other, ['commit', '-m', 'concurrent'], home)
    git(other, ['push', 'origin', 'main'], home)
    const remoteSha = git(bare, ['rev-parse', 'refs/heads/main'], home)

    const res = await invoke(
      { HOME: home, GITHUB_WORKSPACE: repo, INPUT_MODE: 'commit', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
      { npmBinDir: createFakeNpm().binDir },
    )
    expect(res.exitCode).toBe(1)
    expect(res.fileOutputs.committed).toBe('false')
    expect(res.stdout).toContain('Git push failed')
    expect(git(bare, ['rev-parse', 'refs/heads/main'], home)).toBe(remoteSha)
  })
})
