import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ACTION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BOT_NAME = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

const escapeMsg = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const isSubpath = (parent, child) => child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
const tryReal = (p) => { try { return realpathSync(p) } catch { return resolve(p) } }
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return undefined } }
const runCmd = (cmd, args, cwd, env) => spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })

function writeSummary(summaryPath, markdown) {
  if (!summaryPath) return
  try {
    writeFileSync(summaryPath, markdown.endsWith('\n') ? markdown : `${markdown}\n`)
  } catch { /* ignore */ }
}

function writeOutputs(outputPath, outputs) {
  if (!outputPath) return
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]/g, '')}`)
  appendFileSync(outputPath, `${lines.join('\n')}\n`)
}

function safeManifestPaths(manifestPath, workdir) {
  return Object.keys(readJson(manifestPath)?.files ?? {}).filter(
    (p) => p && !isAbsolute(p) && isSubpath(workdir, resolve(workdir, p)),
  )
}

export async function runAction(opts = {}) {
  const { env = process.env, platform = process.platform, actionRoot = ACTION_ROOT, stdout = process.stdout, stderr = process.stderr } = opts
  const outputs = { changed: 'false', committed: 'false', 'commit-sha': '', 'resolved-version': '' }
  let tempDir

  const fail = (message, title = 'everyharness Action failed') => {
    stdout.write(`::error title=${escapeMsg(title)}::${escapeMsg(message)}\n`)
    writeSummary(env.GITHUB_STEP_SUMMARY, `### everyharness failed\n\n${message}`)
    return { exitCode: 1, outputs }
  }
  const forward = (res) => {
    if (res.stdout) stdout.write(res.stdout)
    if (res.stderr) stderr.write(res.stderr)
  }

  try {
    if (platform === 'win32') return fail('everyharness GitHub Action v1 supports Linux and macOS runners only; use ubuntu-latest or macos-latest.', 'Unsupported runner OS')

    const mode = (env.INPUT_MODE ?? '').trim() || 'check'
    if (mode !== 'check' && mode !== 'commit') return fail(`Invalid mode "${mode}": expected 'check' or 'commit'.`, 'Invalid input')

    const workspace = resolve(env.GITHUB_WORKSPACE || process.cwd())
    const workingDirInput = (env['INPUT_WORKING-DIRECTORY'] ?? '').trim() || '.'
    const workdir = resolve(workspace, workingDirInput)
    if (workingDirInput.includes('\0') || isAbsolute(workingDirInput) || (workdir !== workspace && !isSubpath(workspace, workdir)) || !existsSync(workdir) || !statSync(workdir).isDirectory()) {
      return fail(`working-directory "${workingDirInput}" is invalid or escapes workspace.`, 'Invalid working-directory')
    }
    if (runCmd('npm', ['--version'], workspace, env).status !== 0) return fail('npm is required on PATH (add actions/setup-node on self-hosted runners).', 'Missing npm')

    const versionInput = (env.INPUT_VERSION ?? '').trim()
    let spec
    if (!versionInput) {
      const actionPkgVer = readJson(join(actionRoot, 'package.json'))?.version
      if (!actionPkgVer) return fail('Could not read Action package.json version.')
      spec = `everyharness@${actionPkgVer}`
    } else if (versionInput.startsWith('file:')) {
      if (versionInput.length <= 5 || /\s/.test(versionInput)) return fail(`Invalid version "${versionInput}".`, 'Invalid input')
      spec = versionInput
    } else {
      if (/^-|\s/.test(versionInput)) return fail(`Invalid version "${versionInput}".`, 'Invalid input')
      spec = `everyharness@${versionInput}`
    }

    tempDir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'everyharness-action-'))
    const installRes = runCmd('npm', ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', tempDir, spec], workspace, env)
    if (installRes.status !== 0) return fail(`Failed to install ${spec}: ${(installRes.stderr || installRes.stdout || '').trim() || `exit ${installRes.status ?? 1}`}`, 'CLI install failed')

    const pkgDir = join(tempDir, 'node_modules', 'everyharness')
    const cliVer = readJson(join(pkgDir, 'package.json'))?.version
    const cliPath = join(pkgDir, 'dist', 'cli.js')
    if (!cliVer || !existsSync(cliPath)) return fail(`Installed ${spec} is missing package.json or dist/cli.js.`)
    outputs['resolved-version'] = String(cliVer)
    const [maj, min] = String(cliVer).split('.').map(Number)
    if (!(maj > 1 || (maj === 1 && min >= 1))) return fail(`everyharness GitHub Action requires CLI >= 1.1.0 (got ${cliVer})`, 'Unsupported CLI version')

    const runCheck = () => {
      const res = runCmd(process.execPath, [cliPath, 'check', '--dir', workdir, '--format', 'github'], workspace, env)
      forward(res)
      const code = res.status ?? 1
      outputs.changed = String(code === 3)
      writeSummary(env.GITHUB_STEP_SUMMARY, code === 0 ? '### everyharness check: passed' : `### everyharness check: failed (exit ${code})`)
      return { exitCode: code, outputs }
    }
    if (mode === 'check') return runCheck()

    const eventName = (env.GITHUB_EVENT_NAME ?? '').trim()
    if (eventName === 'pull_request_target') return fail('mode: commit refuses pull_request_target for security; use mode: check or trigger on push.', 'Unsafe event context')
    const isForkPr = eventName === 'pull_request' && (!env.GITHUB_REPOSITORY || (env.GITHUB_EVENT_PATH ? readJson(env.GITHUB_EVENT_PATH)?.pull_request?.head?.repo?.full_name : undefined) !== env.GITHUB_REPOSITORY)
    if (eventName === 'merge_group' || isForkPr) {
      stdout.write('::notice::Read-only event context; falling back to check mode\n')
      return runCheck()
    }
    if (eventName !== 'push' && eventName !== 'pull_request' && eventName !== 'workflow_dispatch') return fail(`mode: commit does not support event "${eventName || '(none)'}".`, 'Unsupported event')

    const manifestPath = join(workdir, '.everyharness', 'manifest.json')
    if (existsSync(manifestPath)) {
      const pre = runCmd(process.execPath, [cliPath, 'check', '--dir', workdir, '--format', 'github'], workspace, env)
      if (pre.status === 0 || pre.status === 1) {
        forward(pre)
        writeSummary(env.GITHUB_STEP_SUMMARY, pre.status === 0 ? '### everyharness check: passed' : '### everyharness check: failed (exit 1)')
        return { exitCode: pre.status, outputs }
      }
    }

    const topRes = runCmd('git', ['rev-parse', '--show-toplevel'], workdir, env)
    if (topRes.status !== 0) return fail('working-directory is not inside a git repository.', 'Git error')
    const gitRoot = topRes.stdout.trim()
    const workdirRel = relative(tryReal(gitRoot), tryReal(workdir)).split(sep).join('/')
    if (workdirRel === '..' || workdirRel.startsWith('../') || isAbsolute(workdirRel)) return fail('working-directory resolves outside git repository root.', 'Git error')

    const branch = runCmd('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitRoot, env).stdout?.trim() || ''
    if (!branch) return fail('mode: commit requires an attached git branch (HEAD is detached).', 'Detached HEAD')
    if (eventName === 'pull_request' ? env.GITHUB_HEAD_REF !== branch : env.GITHUB_REF !== `refs/heads/${branch}`) {
      return fail(`Checked-out branch "${branch}" does not match triggering ref.`, 'Branch mismatch')
    }
    if (runCmd('git', ['diff', '--cached', '--quiet'], gitRoot, env).status !== 0) return fail('git index has staged changes; refusing to commit.', 'Dirty git index')
    const statusRes = runCmd('git', ['status', '--porcelain', '--untracked-files=all', '--', workdirRel || '.'], gitRoot, env)
    if (statusRes.status !== 0 || statusRes.stdout.trim()) return fail('working-directory has uncommitted or untracked changes; refusing to commit.', 'Dirty working directory')

    const headRes = runCmd('git', ['rev-parse', 'HEAD'], gitRoot, env)
    if (headRes.status !== 0) return fail('Failed to resolve HEAD SHA.', 'Git error')
    const headSha = headRes.stdout.trim()
    const priorPaths = safeManifestPaths(manifestPath, workdir)
    const tracked = new Set((runCmd('git', ['ls-files', '-z', '--', workdirRel || '.'], gitRoot, env).stdout ?? '').split('\0').filter(Boolean))

    const genRes = runCmd(process.execPath, [cliPath, 'generate', '--dir', workdir], workspace, env)
    forward(genRes)
    if (genRes.status !== 0) return fail(`everyharness generate failed (exit ${genRes.status ?? 1}).`, 'Generation failed')

    const post = runCmd(process.execPath, [cliPath, 'check', '--dir', workdir, '--format', 'github'], workspace, env)
    forward(post)
    if (post.status !== 0) {
      const code = post.status ?? 1
      outputs.changed = String(code === 3)
      writeSummary(env.GITHUB_STEP_SUMMARY, `### everyharness commit: check failed after generate (exit ${code})`)
      return { exitCode: code, outputs }
    }

    const owned = new Set([...priorPaths, ...safeManifestPaths(manifestPath, workdir), '.everyharness/manifest.json', ...(existsSync(join(workdir, 'README.md')) ? ['README.md'] : [])])
    const repoPaths = [...owned].map((p) => (workdirRel ? `${workdirRel}/${p}` : p)).filter((rp) => existsSync(join(gitRoot, rp)) || tracked.has(rp))
    if (repoPaths.length > 0 && runCmd('git', ['--literal-pathspecs', 'add', '-A', '--', ...repoPaths], gitRoot, env).status !== 0) {
      return fail('git add failed.', 'Git error')
    }

    const diffCached = runCmd('git', ['diff', '--cached', '--quiet'], gitRoot, env)
    if (diffCached.status === 0) {
      writeSummary(env.GITHUB_STEP_SUMMARY, '### everyharness commit: no changes')
      return { exitCode: 0, outputs }
    }
    if (diffCached.status !== 1) return fail('git diff --cached failed.', 'Git error')

    const commitMsg = (env['INPUT_COMMIT-MESSAGE'] ?? '').trim() || 'chore: regenerate everyharness files'
    const botEnv = { ...env, GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL }
    const commitRes = runCmd('git', ['commit', '-m', commitMsg], gitRoot, botEnv)
    if (commitRes.status !== 0) return fail(`git commit failed: ${(commitRes.stderr || commitRes.stdout).trim()}`, 'Git commit failed')

    const pushRes = runCmd('git', ['push', `--force-with-lease=refs/heads/${branch}:${headSha}`, 'origin', `HEAD:refs/heads/${branch}`], gitRoot, env)
    if (pushRes.status !== 0) return fail(`git push failed: ${(pushRes.stderr || pushRes.stdout).trim()}`, 'Git push failed')

    outputs.changed = 'true'
    outputs.committed = 'true'
    outputs['commit-sha'] = runCmd('git', ['rev-parse', 'HEAD'], gitRoot, env).stdout.trim()
    writeSummary(env.GITHUB_STEP_SUMMARY, `### everyharness commit: pushed ${outputs['commit-sha']}`)
    return { exitCode: 0, outputs }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  } finally {
    if (tempDir) try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
    writeOutputs(env.GITHUB_OUTPUT, outputs)
  }
}
