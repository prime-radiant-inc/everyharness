import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ACTION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MIN_CLI_VERSION = '1.1.0'
const MAX_ERROR_ANNOTATIONS = 10
const MAX_SUMMARY_BYTES = 1024 * 1024
const MANIFEST_REL_PATH = join('.everyharness', 'manifest.json')
const MANIFEST_TOOL_PREFIX = 'everyharness@'

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
const NUMERIC_ID_RE = /^\d+$/
const EXPLICIT_VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const SOURCE_COPY_ITEMS = ['package.json', 'package-lock.json', 'tsconfig.json', 'src', 'schemas', 'checks']
const TRUNCATION_NOTE = '\n\n_Summary truncated to stay under 1 MiB._\n'

/**
 * Parses a strict SemVer 2.0.0 string, returning null when invalid.
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const match = SEMVER_RE.exec(raw)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ? match[5].split('.') : [],
    raw,
  }
}

function toParsedSemver(value) {
  if (typeof value === 'string') {
    const parsed = parseSemver(value)
    if (!parsed) throw new Error(`Invalid SemVer 2.0 version: "${value}"`)
    return parsed
  }
  if (
    value &&
    typeof value === 'object' &&
    typeof value.major === 'number' &&
    typeof value.minor === 'number' &&
    typeof value.patch === 'number' &&
    Array.isArray(value.prerelease)
  ) {
    return value
  }
  throw new Error(`Invalid SemVer value: ${String(value)}`)
}

/**
 * Compares two SemVer 2.0.0 versions, returning -1, 0, or 1.
 */
export function compareSemver(a, b) {
  const va = toParsedSemver(a)
  const vb = toParsedSemver(b)

  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1

  const aPre = va.prerelease
  const bPre = vb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = NUMERIC_ID_RE.test(ai)
    const bNum = NUMERIC_ID_RE.test(bi)
    if (aNum && bNum) {
      const aBig = BigInt(ai)
      const bBig = BigInt(bi)
      if (aBig !== bBig) return aBig < bBig ? -1 : 1
      continue
    }
    if (aNum !== bNum) return aNum ? -1 : 1
    return ai < bi ? -1 : 1
  }

  if (aPre.length === bPre.length) return 0
  return aPre.length < bPre.length ? -1 : 1
}

/**
 * Escapes GitHub workflow command message data (`%`, `\r`, `\n`).
 */
export function escapeWorkflowData(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

/**
 * Escapes GitHub workflow command property values (`%`, `\r`, `\n`, `:`, `,`).
 */
export function escapeWorkflowProperty(s) {
  return escapeWorkflowData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
}

/**
 * Formats a single-line GitHub Actions `::error` annotation with escaped properties and message.
 */
export function formatErrorAnnotation({ file, title, message } = {}) {
  const props = []
  if (file !== undefined && file !== '') {
    props.push(`file=${escapeWorkflowProperty(file)}`)
  }
  if (title !== undefined && title !== '') {
    props.push(`title=${escapeWorkflowProperty(title)}`)
  }
  const msg = escapeWorkflowData(message ?? '')
  return props.length > 0 ? `::error ${props.join(',')}::${msg}` : `::error::${msg}`
}

function formatNotice(message) {
  return `::notice::${escapeWorkflowData(message)}`
}

export function writeOutputs(outputPath, outputs) {
  if (!outputPath) return
  mkdirSync(dirname(outputPath), { recursive: true })
  const keys = ['changed', 'committed', 'commit-sha', 'resolved-version']
  let prefix = ''
  if (existsSync(outputPath)) {
    const existing = readFileSync(outputPath, 'utf8')
    if (existing.length > 0 && !existing.endsWith('\n')) {
      prefix = '\n'
    }
  }
  const body = keys
    .map((key) => `${key}=${String(outputs[key] ?? '').replace(/[\r\n]/g, '')}`)
    .join('\n')
  appendFileSync(outputPath, `${prefix}${body}\n`, 'utf8')
}

export function writeSummary(summaryPath, markdown) {
  if (!summaryPath) return
  mkdirSync(dirname(summaryPath), { recursive: true })
  let text = String(markdown)
  if (!text.endsWith('\n')) text += '\n'

  if (Buffer.byteLength(text, 'utf8') >= MAX_SUMMARY_BYTES) {
    const budget = MAX_SUMMARY_BYTES - 1 - Buffer.byteLength(TRUNCATION_NOTE, 'utf8')
    let lo = 0
    let hi = text.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) lo = mid
      else hi = mid - 1
    }
    if (lo > 0 && lo < text.length) {
      const code = text.charCodeAt(lo - 1)
      if (code >= 0xd800 && code <= 0xdbff) lo -= 1
    }
    text = text.slice(0, lo) + TRUNCATION_NOTE
  }

  appendFileSync(summaryPath, text, 'utf8')
}

function isContainedIn(parentReal, childReal) {
  if (childReal === parentReal) return true
  if (parentReal === '/') return childReal.startsWith('/')
  return childReal.startsWith(parentReal + sep)
}

function formatCommandFailure(label, res) {
  const detail = [res.error?.message, res.stderr?.trim(), res.stdout?.trim()].filter(Boolean).join('\n')
  return detail ? `${label}: ${detail}` : `${label} (exit ${res.status ?? 'unknown'})`
}

function extractNpmJsonError(stdout, stderr) {
  for (const raw of [stdout, stderr]) {
    if (!raw) continue
    const trimmed = raw.trim()
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && parsed.error) return parsed.error
    } catch {
      // npm often prints human-readable lines before/after the JSON error block
    }
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1))
        if (parsed && typeof parsed === 'object' && parsed.error) return parsed.error
      } catch {
        // Ignore non-JSON braces
      }
    }
  }
  return null
}

function matchesTopLevelEveryharness(text, targetVersion) {
  if (!text) return false
  if (text.includes(`everyharness@${targetVersion}`)) return true
  if (/\/@[^/\s]+\/everyharness(?:\/|$|\s|['"-])/.test(text)) return false
  return /\/everyharness(?:\/-|(?=\s|['"]|$))/.test(text)
}

function isTopLevelEveryharnessNotFound(res, targetVersion) {
  const errObj = extractNpmJsonError(res.stdout, res.stderr)
  if (errObj) {
    const code = errObj.code
    if (code !== 'E404' && code !== 'ETARGET') return false
    const primary = String(errObj.summary ?? '') || String(errObj.detail ?? '')
    return matchesTopLevelEveryharness(primary, targetVersion)
  }
  const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`
  if (!/\bcode\s+(E404|ETARGET)\b/.test(combined)) return false
  return matchesTopLevelEveryharness(combined, targetVersion)
}

function assertNpmAvailable(env) {
  const check = spawnSync('npm', ['--version'], { env, encoding: 'utf8' })
  if (check.error || check.status !== 0) {
    throw new Error(
      'npm was not found on PATH; add actions/setup-node (Node 24+) before using everyharness.',
    )
  }
}

function readManifestToolVersion(workdir) {
  const manifestAbs = join(workdir, MANIFEST_REL_PATH)
  if (!existsSync(manifestAbs)) return { exists: false, rawTool: null, semver: null }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(manifestAbs, 'utf8'))
  } catch (err) {
    return { exists: true, invalidJson: true, error: err, rawTool: null, semver: null }
  }
  const rawTool = typeof parsed?.tool === 'string' ? parsed.tool : null
  if (!rawTool || !rawTool.startsWith(MANIFEST_TOOL_PREFIX)) {
    return { exists: true, invalidJson: false, rawTool, semver: null }
  }
  const ver = rawTool.slice(MANIFEST_TOOL_PREFIX.length)
  return { exists: true, invalidJson: false, rawTool, semver: parseSemver(ver) ? ver : null }
}

/**
 * Resolves the `everyharness` CLI executable (`>= 1.1.0`) for `versionInput`
 * (`''`, `'manifest'`, `'source'`, or `<explicit>`), enforcing the no-downgrade guard.
 */
export function resolveCli(opts) {
  const {
    versionInput = '',
    workdir,
    actionRoot = DEFAULT_ACTION_ROOT,
    tempRoot,
    env = process.env,
  } = opts ?? {}

  assertNpmAvailable(env)

  const actionPkgPath = join(actionRoot, 'package.json')
  if (!existsSync(actionPkgPath)) {
    throw new Error(`Action package.json not found at ${actionPkgPath}`)
  }
  const actionPkg = JSON.parse(readFileSync(actionPkgPath, 'utf8'))
  const actionPkgVersion = String(actionPkg.version ?? '')
  if (!parseSemver(actionPkgVersion)) {
    throw new Error(`Invalid version "${actionPkgVersion}" in ${actionPkgPath}`)
  }

  const baseTemp = tempRoot || env.RUNNER_TEMP || tmpdir()
  mkdirSync(baseTemp, { recursive: true })
  const workTempDir = mkdtempSync(join(baseTemp, 'eh-action-'))

  const notices = []

  const buildFromSource = () => {
    for (const item of SOURCE_COPY_ITEMS) {
      const srcPath = join(actionRoot, item)
      if (!existsSync(srcPath)) {
        throw new Error(`Missing required source item "${item}" in actionRoot ${actionRoot}`)
      }
      cpSync(srcPath, join(workTempDir, item), { recursive: true })
    }

    const ciRes = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: workTempDir,
      env,
      encoding: 'utf8',
    })
    if (ciRes.error || ciRes.status !== 0) {
      throw new Error(formatCommandFailure('npm ci failed during version=source build', ciRes))
    }

    const buildRes = spawnSync('npm', ['run', 'build'], {
      cwd: workTempDir,
      env,
      encoding: 'utf8',
    })
    if (buildRes.error || buildRes.status !== 0) {
      throw new Error(formatCommandFailure('npm run build failed during version=source build', buildRes))
    }

    const cliPath = join(workTempDir, 'dist', 'cli.js')
    if (!existsSync(cliPath)) {
      throw new Error(`Built CLI entrypoint not found at ${cliPath}`)
    }
    if (compareSemver(actionPkgVersion, MIN_CLI_VERSION) < 0) {
      throw new Error(
        `Source everyharness@${actionPkgVersion} is below minimum supported version ${MIN_CLI_VERSION}`,
      )
    }

    return {
      cliPath,
      cliVersion: actionPkgVersion,
      resolvedVersionLabel: `source@${actionPkgVersion}`,
    }
  }

  const installFromNpm = (spec) => {
    const res = spawnSync(
      'npm',
      [
        'install',
        '--no-save',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--json',
        '--prefix',
        workTempDir,
        `everyharness@${spec}`,
      ],
      { env, encoding: 'utf8' },
    )
    if (res.error || res.status !== 0) {
      return { ok: false, res }
    }

    const pkgDir = join(workTempDir, 'node_modules', 'everyharness')
    const installedPkgPath = join(pkgDir, 'package.json')
    if (!existsSync(installedPkgPath)) {
      throw new Error(`Installed package.json missing at ${installedPkgPath}`)
    }
    const installedPkg = JSON.parse(readFileSync(installedPkgPath, 'utf8'))
    const installedVer = String(installedPkg.version ?? '')
    if (!parseSemver(installedVer)) {
      throw new Error(`Installed everyharness package has invalid SemVer version "${installedVer}"`)
    }
    if (compareSemver(installedVer, MIN_CLI_VERSION) < 0) {
      throw new Error(
        `Resolved everyharness@${installedVer} is below minimum supported version ${MIN_CLI_VERSION}. Regenerate with \`npx everyharness@^${MIN_CLI_VERSION} generate\`.`,
      )
    }

    const binField = installedPkg.bin
    const binRel =
      typeof binField === 'string'
        ? binField
        : binField && typeof binField.everyharness === 'string'
          ? binField.everyharness
          : join('dist', 'cli.js')
    const cliPath = resolve(pkgDir, binRel)
    if (!existsSync(cliPath)) {
      throw new Error(`Installed CLI entrypoint not found at ${cliPath}`)
    }
    const realPkgDir = realpathSync(pkgDir)
    const realCliPath = realpathSync(cliPath)
    if (!isContainedIn(realPkgDir, realCliPath)) {
      throw new Error(`Installed CLI bin path "${binRel}" escapes package root`)
    }

    return {
      ok: true,
      cliPath,
      cliVersion: installedVer,
      resolvedVersionLabel: installedVer,
    }
  }

  try {
    let resolved
    if (versionInput === 'source') {
      resolved = buildFromSource()
    } else if (versionInput === 'manifest') {
      const info = readManifestToolVersion(workdir)
      if (!info.exists) {
        throw new Error(`version="manifest" requested, but ${MANIFEST_REL_PATH} does not exist in ${workdir}`)
      }
      if (info.invalidJson) {
        throw new Error(`Invalid JSON in ${MANIFEST_REL_PATH}: ${info.error.message}`)
      }
      if (!info.semver) {
        throw new Error(
          `${MANIFEST_REL_PATH} "tool" (${info.rawTool ?? 'missing'}) must be a strict SemVer string "everyharness@<semver>", not a mutable tag`,
        )
      }
      if (compareSemver(info.semver, MIN_CLI_VERSION) < 0) {
        throw new Error(
          `Manifest tool version ${info.semver} is below minimum supported version ${MIN_CLI_VERSION}. Migrate locally with \`npx everyharness@^${MIN_CLI_VERSION} generate\`.`,
        )
      }
      const installRes = installFromNpm(info.semver)
      if (!installRes.ok) {
        throw new Error(formatCommandFailure(`Failed to install everyharness@${info.semver}`, installRes.res))
      }
      resolved = installRes
    } else if (versionInput === '') {
      const installRes = installFromNpm(actionPkgVersion)
      if (installRes.ok) {
        resolved = installRes
      } else if (isTopLevelEveryharnessNotFound(installRes.res, actionPkgVersion)) {
        notices.push(
          `everyharness@${actionPkgVersion} is not published on npm yet; falling back to version: source build.`,
        )
        resolved = buildFromSource()
      } else {
        throw new Error(formatCommandFailure(`Failed to install everyharness@${actionPkgVersion}`, installRes.res))
      }
    } else {
      if (!EXPLICIT_VERSION_RE.test(versionInput) || versionInput.includes('..')) {
        throw new Error(`Invalid version input "${versionInput}": must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`)
      }
      const explicitSemver = parseSemver(versionInput)
      if (explicitSemver && compareSemver(explicitSemver, MIN_CLI_VERSION) < 0) {
        throw new Error(
          `Requested version "${versionInput}" is below minimum supported version ${MIN_CLI_VERSION}`,
        )
      }
      const installRes = installFromNpm(versionInput)
      if (!installRes.ok) {
        throw new Error(formatCommandFailure(`Failed to install everyharness@${versionInput}`, installRes.res))
      }
      resolved = installRes
    }

    // SemVer no-downgrade guard against .everyharness/manifest.json
    const manifestInfo = readManifestToolVersion(workdir)
    if (manifestInfo.exists && !manifestInfo.invalidJson && manifestInfo.semver) {
      if (compareSemver(manifestInfo.semver, resolved.cliVersion) > 0) {
        throw new Error(
          `manifest was generated by everyharness@${manifestInfo.semver}, which is newer than resolved CLI ${resolved.cliVersion} — bump the Action/version or regenerate explicitly`,
        )
      }
    }

    return {
      cliPath: resolved.cliPath,
      cliVersion: resolved.cliVersion,
      resolvedVersionLabel: resolved.resolvedVersionLabel,
      notices,
      tempDir: workTempDir,
    }
  } catch (err) {
    rmSync(workTempDir, { recursive: true, force: true })
    throw err
  }
}

function repoRelativePath(workdirRel, fileRel) {
  if (!fileRel) return ''
  return workdirRel ? `${workdirRel}/${fileRel}` : fileRel
}

function parseCheckDiagnosticLine(line, workdirRel) {
  if (line.startsWith('drift: ')) {
    const rest = line.slice('drift: '.length)
    const modMatch = /^(.*) was modified after generation \(.*\)$/.exec(rest)
    if (modMatch) {
      return { file: repoRelativePath(workdirRel, modMatch[1]), title: 'Generated file drifted', message: line }
    }
    const missMatch = /^(.*) is recorded in the manifest but missing from disk \(.*\)$/.exec(rest)
    if (missMatch) {
      return { file: repoRelativePath(workdirRel, missMatch[1]), title: 'Generated file missing', message: line }
    }
    return { title: 'Generated file drift', message: line }
  }

  if (line.startsWith('version: ')) {
    const rest = line.slice('version: '.length)
    const verMatch = /^(.+?) \(([^)]+)\) is /.exec(rest)
    return {
      file: verMatch ? repoRelativePath(workdirRel, verMatch[1]) : undefined,
      title: 'Version mismatch',
      message: line,
    }
  }

  if (line.startsWith('stale: ')) {
    const rest = line.slice('stale: '.length)
    const missingMan = /^missing generation manifest \(([^)]+)\)/.exec(rest)
    if (missingMan) {
      return {
        file: repoRelativePath(workdirRel, missingMan[1]),
        title: 'Missing generation manifest',
        message: line,
      }
    }
    const patterns = [
      { re: /^(.+?) entries do not match expected generation/, title: 'Stale generation manifest' },
      { re: /^(.+?) needs to be generated/, title: 'Missing generated file' },
      { re: /^(README\.md) install section is out of date/, title: 'Outdated README install section' },
      { re: /^(.+?) is out of date/, title: 'Outdated generated file' },
      { re: /^(.+?) would be pruned/, title: 'Stale generated file' },
    ]
    for (const p of patterns) {
      const m = p.re.exec(rest)
      if (m) {
        return { file: repoRelativePath(workdirRel, m[1]), title: p.title, message: line }
      }
    }
    return { title: 'Stale generated output', message: line }
  }

  if (line.startsWith('schema: ')) {
    const rest = line.slice('schema: '.length)
    const schemaMatch = /^(\.claude-plugin\/plugin\.json|plugin\.json|mcp\.json)(?:\/[^:]*)?:\s*/.exec(rest)
    return {
      file: schemaMatch ? repoRelativePath(workdirRel, schemaMatch[1]) : undefined,
      title: 'Schema validation error',
      message: line,
    }
  }

  return null
}

/**
 * Executes `everyharness check --dir <workdir>`, emits bounded workflow annotations,
 * and writes `$GITHUB_STEP_SUMMARY`.
 */
export async function runCheckMode({
  cliPath,
  cliVersion,
  workdir,
  workdirRel,
  env,
  stdout,
  stderr,
  outputs,
  emitError,
  summaryPath,
}) {
  const res = spawnSync(process.execPath, [cliPath, 'check', '--dir', workdir], {
    cwd: workdir,
    env,
    encoding: 'utf8',
  })

  if (res.stdout) stdout.write(res.stdout)
  if (res.stderr) stderr.write(res.stderr)

  const workdirLabel = workdirRel || '.'

  if (res.error || res.status === null) {
    const msg = formatCommandFailure('everyharness check failed to execute', res)
    emitError({ file: repoRelativePath(workdirRel, 'everyharness.yaml'), title: 'everyharness check failed', message: msg })
    writeSummary(
      summaryPath,
      [
        '### everyharness check',
        '',
        '- **Status:** Failed',
        `- **CLI:** \`${outputs['resolved-version']}\``,
        `- **Working directory:** \`${workdirLabel}\``,
        '',
        '```',
        msg,
        '```',
      ].join('\n'),
    )
    outputs.changed = 'false'
    outputs.committed = 'false'
    outputs['commit-sha'] = ''
    return { exitCode: 1, outputs }
  }

  if (res.status === 0) {
    outputs.changed = 'false'
    outputs.committed = 'false'
    outputs['commit-sha'] = ''
    writeSummary(
      summaryPath,
      [
        '### everyharness check',
        '',
        '- **Status:** Clean',
        '- **Mode:** `check`',
        `- **CLI:** \`${outputs['resolved-version']}\``,
        `- **Working directory:** \`${workdirLabel}\``,
      ].join('\n'),
    )
    return { exitCode: 0, outputs }
  }

  const exitCode = res.status === 1 || res.status === 2 || res.status === 3 ? res.status : 1
  outputs.changed = exitCode === 3 ? 'true' : 'false'
  outputs.committed = 'false'
  outputs['commit-sha'] = ''

  const rawDiag = (res.stderr || res.stdout || '').trim()
  const lines = rawDiag ? rawDiag.split(/\r?\n/).filter((l) => l.length > 0) : []
  const errorLines = lines.filter((l) => !l.startsWith('warning: '))

  const regenCmd = workdirRel
    ? `npx everyharness@${cliVersion} generate --dir ${workdirRel}`
    : `npx everyharness@${cliVersion} generate`

  if (exitCode === 1) {
    const message = errorLines.join('\n') || `everyharness check failed with exit code ${exitCode}`
    const configPath = join(workdir, 'everyharness.yaml')
    emitError({
      file: existsSync(configPath) ? repoRelativePath(workdirRel, 'everyharness.yaml') : undefined,
      title: 'everyharness check failed',
      message,
    })
  } else {
    const parsedDiagnostics = errorLines
      .map((line) => parseCheckDiagnosticLine(line, workdirRel))
      .filter(Boolean)
    const hasStale = errorLines.some((l) => l.startsWith('stale: '))

    if (hasStale) {
      emitError({
        file: repoRelativePath(workdirRel, 'everyharness.yaml'),
        title: 'Generated files are out of date',
        message: `Generated files are out of sync. Run \`${regenCmd}\` and commit the updated files.`,
      })
    }

    for (const diag of parsedDiagnostics) {
      emitError(diag)
    }

    if (!hasStale && parsedDiagnostics.length === 0) {
      emitError({
        file: repoRelativePath(workdirRel, 'everyharness.yaml'),
        title: 'everyharness check failed',
        message: errorLines.join('\n') || `everyharness check exited with ${exitCode}`,
      })
    }
  }

  const summaryLines = [
    '### everyharness check',
    '',
    `- **Status:** Failed (exit ${exitCode})`,
    '- **Mode:** `check`',
    `- **CLI:** \`${outputs['resolved-version']}\``,
    `- **Working directory:** \`${workdirLabel}\``,
  ]
  if (exitCode === 3) {
    summaryLines.push(`- **Remediation:** Run \`${regenCmd}\``)
  }
  if (lines.length > 0) {
    summaryLines.push('', '#### Diagnostics', '', ...lines.map((l) => `- \`${l.replace(/`/g, "'")}\``))
  }
  writeSummary(summaryPath, summaryLines.join('\n'))

  return { exitCode, outputs }
}

/**
 * Main GitHub Action entrypoint. Reads `INPUT_*` env vars, validates runner platform
 * and workspace containment, resolves CLI `>= 1.1.0`, executes `mode`, and always
 * writes `$GITHUB_OUTPUT` on exit.
 */
export async function runAction(opts = {}) {
  const {
    env = process.env,
    platform = process.platform,
    actionRoot = DEFAULT_ACTION_ROOT,
    stdout = process.stdout,
    stderr = process.stderr,
  } = opts

  const outputs = {
    changed: 'false',
    committed: 'false',
    'commit-sha': '',
    'resolved-version': '',
  }

  let annotationCount = 0
  const emitError = (annotation) => {
    if (annotationCount >= MAX_ERROR_ANNOTATIONS) return false
    annotationCount += 1
    stdout.write(`${formatErrorAnnotation(annotation)}\n`)
    return true
  }
  const emitNotice = (message) => {
    stdout.write(`${formatNotice(message)}\n`)
  }

  let tempDirToClean
  try {
    if (platform === 'win32') {
      emitError({
        title: 'Unsupported runner OS',
        message:
          'everyharness GitHub Action v1 supports Linux and macOS runners only; run this job on ubuntu-latest or macos-latest.',
      })
      return { exitCode: 1, outputs }
    }

    const mode = (env.INPUT_MODE ?? '').trim() || 'check'
    if (mode !== 'check' && mode !== 'commit') {
      emitError({
        title: 'Invalid input',
        message: `Invalid mode "${mode}": expected 'check' or 'commit'.`,
      })
      return { exitCode: 1, outputs }
    }

    const drift = (env.INPUT_DRIFT ?? '').trim() || 'fail'
    if (drift !== 'fail' && drift !== 'overwrite') {
      emitError({
        title: 'Invalid input',
        message: `Invalid drift "${drift}": expected 'fail' or 'overwrite'.`,
      })
      return { exitCode: 1, outputs }
    }

    if (mode === 'check' && drift === 'overwrite') {
      emitError({
        title: 'Invalid input combination',
        message: "drift: 'overwrite' is only supported in mode: 'commit' (mode: 'check' is read-only).",
      })
      return { exitCode: 1, outputs }
    }

    const versionInput = (env.INPUT_VERSION ?? '').trim()
    const workingDirInput = (env['INPUT_WORKING-DIRECTORY'] ?? '').trim() || '.'
    const _commitMessage = (env['INPUT_COMMIT-MESSAGE'] ?? '').trim() || 'chore: regenerate everyharness files'

    if (workingDirInput.includes('\0') || isAbsolute(workingDirInput)) {
      emitError({
        title: 'Invalid working-directory',
        message: `working-directory "${workingDirInput}" must be a relative path inside GITHUB_WORKSPACE.`,
      })
      return { exitCode: 1, outputs }
    }

    const workspaceRaw = env.GITHUB_WORKSPACE || process.cwd()
    if (!existsSync(workspaceRaw)) {
      emitError({
        title: 'Workspace not found',
        message: `GITHUB_WORKSPACE does not exist: ${workspaceRaw}`,
      })
      return { exitCode: 1, outputs }
    }
    const realWorkspace = realpathSync(resolve(workspaceRaw))
    const candidateWorkdir = resolve(realWorkspace, workingDirInput)
    if (!existsSync(candidateWorkdir) || !statSync(candidateWorkdir).isDirectory()) {
      emitError({
        title: 'Invalid working-directory',
        message: `working-directory "${workingDirInput}" does not exist or is not a directory.`,
      })
      return { exitCode: 1, outputs }
    }
    const realWorkdir = realpathSync(candidateWorkdir)
    if (!isContainedIn(realWorkspace, realWorkdir)) {
      emitError({
        title: 'working-directory escapes workspace',
        message: `working-directory "${workingDirInput}" resolves outside workspace "${realWorkspace}".`,
      })
      return { exitCode: 1, outputs }
    }
    const workdirRel = realWorkdir === realWorkspace ? '' : relative(realWorkspace, realWorkdir).split(sep).join('/')

    const resolved = resolveCli({
      versionInput,
      workdir: realWorkdir,
      actionRoot,
      tempRoot: env.RUNNER_TEMP,
      env,
    })
    tempDirToClean = resolved.tempDir
    outputs['resolved-version'] = resolved.resolvedVersionLabel

    for (const notice of resolved.notices) {
      emitNotice(notice)
    }

    if (mode === 'check') {
      return await runCheckMode({
        cliPath: resolved.cliPath,
        cliVersion: resolved.cliVersion,
        workdir: realWorkdir,
        workdirRel,
        env,
        stdout,
        stderr,
        outputs,
        emitError,
        summaryPath: env.GITHUB_STEP_SUMMARY,
      })
    }

    if (mode === 'commit') {
      throw new Error('mode: commit is not implemented yet')
    }

    return { exitCode: 1, outputs }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    emitError({ title: 'everyharness Action failed', message })
    stderr.write(`${message}\n`)
    return { exitCode: 1, outputs }
  } finally {
    if (tempDirToClean) {
      try {
        rmSync(tempDirToClean, { recursive: true, force: true })
      } catch {
        // Best-effort temp cleanup
      }
    }
    writeOutputs(env.GITHUB_OUTPUT, outputs)
  }
}
