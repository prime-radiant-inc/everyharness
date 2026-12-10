import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ACTION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const escapeMsg = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const isSubpath = (parent, child) => child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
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

export async function runAction(opts = {}) {
  const { env = process.env, platform = process.platform, actionRoot = ACTION_ROOT, stdout = process.stdout, stderr = process.stderr } = opts
  const outputs = { changed: 'false', 'resolved-version': '' }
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
    if (mode !== 'check') return fail(`Invalid mode "${mode}": expected 'check'.`, 'Invalid input')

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
    return runCheck()
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  } finally {
    if (tempDir) try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
    writeOutputs(env.GITHUB_OUTPUT, outputs)
  }
}
