import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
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
const GIT_MAX_BUFFER = 16 * 1024 * 1024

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

function runCliSubcommand(cliPath, args, cwd, env, stdout, stderr) {
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  })
  if (res.stdout) stdout.write(res.stdout)
  if (res.stderr) stderr.write(res.stderr)
  return res
}

function writeSummaryBlock(summaryPath, heading, status, mode, resolvedVersion, workdirRel, extraLines = []) {
  const workdirLabel = workdirRel || '.'
  writeSummary(
    summaryPath,
    [
      heading,
      '',
      `- **Status:** ${status}`,
      `- **Mode:** \`${mode}\``,
      `- **CLI:** \`${resolvedVersion}\``,
      `- **Working directory:** \`${workdirLabel}\``,
      ...extraLines,
    ].join('\n'),
  )
}

function formatRemediationCmd(cliVersion, subcommand, workdirRel) {
  const dirFlag = workdirRel ? ` --dir ${workdirRel}` : ''
  return `npx everyharness@${cliVersion} ${subcommand}${dirFlag}`
}

function reportCliFailure({
  exitCode,
  modeLabel,
  cliVersion,
  workdir,
  workdirRel,
  rawDiag,
  outputs,
  emitError,
  summaryPath,
  primaryAnnotation,
  extraSummaryLines = [],
  remediation,
}) {
  outputs.changed = exitCode === 3 ? 'true' : 'false'
  outputs.committed = 'false'
  outputs['commit-sha'] = ''

  const lines = rawDiag ? rawDiag.split(/\r?\n/).filter((l) => l.length > 0) : []
  const errorLines = lines.filter((l) => !l.startsWith('warning: '))

  const regenCmd = formatRemediationCmd(cliVersion, 'generate', workdirRel)
  const bumpCmd = formatRemediationCmd(cliVersion, 'bump <version>', workdirRel)

  if (primaryAnnotation) {
    emitError(primaryAnnotation)
  }

  if (exitCode === 1) {
    if (!primaryAnnotation) {
      const message = errorLines.join('\n') || `everyharness ${modeLabel} failed with exit code ${exitCode}`
      const configPath = join(workdir, 'everyharness.yaml')
      emitError({
        file: existsSync(configPath) ? repoRelativePath(workdirRel, 'everyharness.yaml') : undefined,
        title: `everyharness ${modeLabel} failed`,
        message,
      })
    }
  } else {
    const parsedDiagnostics = errorLines
      .map((line) => parseCheckDiagnosticLine(line, workdirRel))
      .filter(Boolean)
    const hasStale = errorLines.some((l) => l.startsWith('stale: '))

    if (!primaryAnnotation && hasStale) {
      emitError({
        file: repoRelativePath(workdirRel, 'everyharness.yaml'),
        title: 'Generated files are out of date',
        message: `Generated files are out of sync. Run \`${regenCmd}\` and commit the updated files.`,
      })
    }

    for (const diag of parsedDiagnostics) {
      emitError(diag)
    }

    if (!primaryAnnotation && !hasStale && parsedDiagnostics.length === 0) {
      emitError({
        file: repoRelativePath(workdirRel, 'everyharness.yaml'),
        title: `everyharness ${modeLabel} failed`,
        message: errorLines.join('\n') || `everyharness ${modeLabel} exited with ${exitCode}`,
      })
    }
  }

  const summaryExtra = [...extraSummaryLines]
  if (exitCode === 3) {
    let resolvedRemediation = remediation
    if (!resolvedRemediation) {
      const hasVersionDrift = errorLines.some((l) => l.startsWith('version: '))
      const hasGenOrDrift = errorLines.some((l) => l.startsWith('stale: ') || l.startsWith('drift: '))
      if (hasVersionDrift && hasGenOrDrift) {
        resolvedRemediation = `Run \`${regenCmd}\` and \`${bumpCmd}\``
      } else if (hasVersionDrift) {
        resolvedRemediation = `Run \`${bumpCmd}\``
      } else {
        resolvedRemediation = `Run \`${regenCmd}\``
      }
    }
    summaryExtra.push(`- **Remediation:** ${resolvedRemediation}`)
  }
  if (lines.length > 0) {
    summaryExtra.push('', '#### Diagnostics', '', ...lines.map((l) => `- \`${l.replace(/`/g, "'")}\``))
  }
  writeSummaryBlock(
    summaryPath,
    `### everyharness ${modeLabel}`,
    `Failed (exit ${exitCode})`,
    modeLabel,
    outputs['resolved-version'],
    workdirRel,
    summaryExtra,
  )

  return { exitCode, outputs }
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
  const res = runCliSubcommand(cliPath, ['check', '--dir', workdir], workdir, env, stdout, stderr)

  if (res.error || res.status === null) {
    const msg = formatCommandFailure('everyharness check failed to execute', res)
    emitError({ file: repoRelativePath(workdirRel, 'everyharness.yaml'), title: 'everyharness check failed', message: msg })
    writeSummaryBlock(summaryPath, '### everyharness check', 'Failed', 'check', outputs['resolved-version'], workdirRel, [
      '',
      '```',
      msg,
      '```',
    ])
    outputs.changed = 'false'
    outputs.committed = 'false'
    outputs['commit-sha'] = ''
    return { exitCode: 1, outputs }
  }

  if (res.status === 0) {
    outputs.changed = 'false'
    outputs.committed = 'false'
    outputs['commit-sha'] = ''
    writeSummaryBlock(summaryPath, '### everyharness check', 'Clean', 'check', outputs['resolved-version'], workdirRel)
    return { exitCode: 0, outputs }
  }

  const exitCode = res.status === 1 || res.status === 2 || res.status === 3 ? res.status : 1
  return reportCliFailure({
    exitCode,
    modeLabel: 'check',
    cliVersion,
    workdir,
    workdirRel,
    rawDiag: (res.stderr || res.stdout || '').trim(),
    outputs,
    emitError,
    summaryPath,
  })
}

const BOT_NAME = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

function runGit(args, cwd, env) {
  return spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER })
}

function gitOrThrow(args, cwd, env, label) {
  const res = runGit(args, cwd, env)
  if (res.error || res.status !== 0) {
    throw new Error(formatCommandFailure(label, res))
  }
  return res.stdout
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath)
    return true
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false
    throw e
  }
}

function isSafePluginRelPath(realWorkdir, relPath) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0')
  ) {
    return false
  }
  const segments = relPath.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false
  const abs = resolve(realWorkdir, relPath)
  if (!isContainedIn(realWorkdir, abs)) return false

  let cur = realWorkdir
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i])
    let st
    try {
      st = lstatSync(cur)
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) break
      return false
    }
    if (i === segments.length - 1 && st.isSymbolicLink()) return false
    if (st.isSymbolicLink()) {
      try {
        if (!isContainedIn(realWorkdir, realpathSync(cur))) return false
      } catch {
        return false
      }
    }
  }
  try {
    if (existsSync(abs) && !isContainedIn(realWorkdir, realpathSync(abs))) return false
  } catch {
    return false
  }
  return true
}

function parsePorcelainZPaths(raw) {
  const tokens = raw.split('\0')
  const paths = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (!tok) continue
    const status = tok.slice(0, 2)
    const filePath = tok.slice(3)
    if (filePath) paths.push(filePath)
    if (status.includes('R') || status.includes('C')) {
      i += 1
    }
  }
  return paths
}

function failCommitStep(summaryPath, outputs, workdirRel, emitError, title, message) {
  emitError({ title, message })
  writeSummaryBlock(summaryPath, '### everyharness commit', 'Failed', 'commit', outputs['resolved-version'], workdirRel, [
    '',
    '```',
    message,
    '```',
  ])
  outputs.changed = 'false'
  outputs.committed = 'false'
  outputs['commit-sha'] = ''
  return { exitCode: 1, outputs }
}

function resolveCommitGitContext({ workdir, workdirRel, eventName, env, outputs, emitError, summaryPath }) {
  const topRes = runGit(['rev-parse', '--show-toplevel'], workdir, env)
  if (topRes.error || topRes.status !== 0 || !topRes.stdout.trim()) {
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Git repository check failed',
        formatCommandFailure('Failed to locate git repository root for working-directory', topRes),
      ),
    }
  }

  const gitRoot = realpathSync(topRes.stdout.trim())
  if (!isContainedIn(gitRoot, workdir)) {
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Invalid git working-directory',
        `Working directory "${workdir}" is not contained inside git repository root "${gitRoot}".`,
      ),
    }
  }

  const workdirRelToGit = workdir === gitRoot ? '' : relative(gitRoot, workdir).split(sep).join('/')
  const toGitPath = (pluginRelPath) => (workdirRelToGit ? `${workdirRelToGit}/${pluginRelPath}` : pluginRelPath)

  const branchRes = runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], gitRoot, env)
  if (branchRes.error || branchRes.status !== 0 || !branchRes.stdout.trim()) {
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Detached HEAD',
        'mode: commit requires an attached branch checkout (HEAD is detached). Trigger mode: commit on push to writable branches, or pass `ref: ${{ github.head_ref }}` to actions/checkout on same-repo pull_request workflows.',
      ),
    }
  }
  const branch = branchRes.stdout.trim()

  if (eventName === 'push') {
    const expectedRef = `refs/heads/${branch}`
    const actualRef = env.GITHUB_REF ?? ''
    if (actualRef !== expectedRef) {
      return {
        ok: false,
        result: failCommitStep(
          summaryPath,
          outputs,
          workdirRel,
          emitError,
          'Branch mismatch',
          `Checked out branch "${branch}" (${expectedRef}) does not match GITHUB_REF "${actualRef}".`,
        ),
      }
    }
  } else if (eventName === 'pull_request') {
    const actualHeadRef = env.GITHUB_HEAD_REF ?? ''
    if (actualHeadRef !== branch) {
      return {
        ok: false,
        result: failCommitStep(
          summaryPath,
          outputs,
          workdirRel,
          emitError,
          'Branch mismatch',
          `Checked out branch "${branch}" does not match GITHUB_HEAD_REF "${actualHeadRef}".`,
        ),
      }
    }
  }

  const cachedRes = runGit(['diff', '--cached', '--quiet'], gitRoot, env)
  if (cachedRes.error || (cachedRes.status !== 0 && cachedRes.status !== 1)) {
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Git index check failed',
        formatCommandFailure('Failed to inspect staged git index', cachedRes),
      ),
    }
  }
  if (cachedRes.status === 1) {
    const stagedRes = runGit(['diff', '--cached', '--name-only', '-z'], gitRoot, env)
    const stagedPaths = stagedRes.status === 0 ? stagedRes.stdout.split('\0').filter(Boolean) : []
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Dirty git index',
        `Repository has pre-staged changes in the git index before generation${stagedPaths.length ? `: ${stagedPaths.join(', ')}` : ''}. Commit or reset staged changes before running mode: commit.`,
      ),
    }
  }

  const statusPathspec = workdirRelToGit || '.'
  const statusRes = runGit(
    ['status', '--porcelain', '--untracked-files=all', '-z', '--', statusPathspec],
    gitRoot,
    env,
  )
  if (statusRes.error || statusRes.status !== 0) {
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Git status check failed',
        formatCommandFailure(`Failed to inspect git status for ${statusPathspec}`, statusRes),
      ),
    }
  }
  if (statusRes.stdout.length > 0) {
    const dirtyPaths = parsePorcelainZPaths(statusRes.stdout)
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Dirty working directory',
        `Working directory "${workdirRel || '.'}" has uncommitted or untracked changes: ${dirtyPaths.join(', ')}. Clean or commit them before running mode: commit.`,
      ),
    }
  }

  const headRes = runGit(['rev-parse', '--verify', 'HEAD'], gitRoot, env)
  if (headRes.error || headRes.status !== 0 || !headRes.stdout.trim()) {
    return {
      ok: false,
      result: failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Git HEAD check failed',
        formatCommandFailure('Failed to resolve current HEAD commit SHA', headRes),
      ),
    }
  }

  return {
    ok: true,
    gitRoot,
    toGitPath,
    branch,
    headSha: headRes.stdout.trim(),
  }
}

function runCommitPreGenerateGuard({
  cliPath,
  cliVersion,
  workdir,
  workdirRel,
  drift,
  env,
  stdout,
  stderr,
  outputs,
  emitError,
  emitNotice,
  summaryPath,
}) {
  const manifestAbs = join(workdir, MANIFEST_REL_PATH)
  if (!pathExistsOrSymlink(manifestAbs)) {
    return { done: false }
  }

  const valRes = runCliSubcommand(cliPath, ['validate', '--dir', workdir], workdir, env, stdout, stderr)
  if (valRes.error || valRes.status === null || valRes.status === 1) {
    const rawDiag =
      (valRes.stderr || valRes.stdout || '').trim() || formatCommandFailure('everyharness validate failed', valRes)
    return {
      done: true,
      result: reportCliFailure({
        exitCode: 1,
        modeLabel: 'commit',
        cliVersion,
        workdir,
        workdirRel,
        rawDiag,
        outputs,
        emitError,
        summaryPath,
      }),
    }
  }

  if (valRes.status === 3) {
    if (drift === 'fail') {
      return {
        done: true,
        result: reportCliFailure({
          exitCode: 3,
          modeLabel: 'commit',
          cliVersion,
          workdir,
          workdirRel,
          rawDiag: (valRes.stderr || valRes.stdout || '').trim(),
          outputs,
          emitError,
          summaryPath,
          primaryAnnotation: {
            file: repoRelativePath(workdirRel, 'everyharness.yaml'),
            title: 'Generated file drift detected',
            message: `Generated files were modified or deleted after last generation. Re-run with \`drift: overwrite\` for conflict recovery (or run \`npx everyharness@${cliVersion} generate\` locally).`,
          },
          extraSummaryLines: ['- **Recovery:** Set `drift: overwrite` to regenerate over drifted manifest-tracked files.'],
        }),
      }
    }
    emitNotice('Overwriting drifted generated files (drift: overwrite)')
    return { done: false }
  }

  if (valRes.status === 2) {
    // Schema-only error with no drift: continue so regeneration with the current CLI
    // can repair outdated schema output before post-generate `check` gates the commit.
    return { done: false }
  }

  if (valRes.status !== 0) {
    const rawDiag =
      (valRes.stderr || valRes.stdout || '').trim() || formatCommandFailure('everyharness validate failed', valRes)
    return {
      done: true,
      result: reportCliFailure({
        exitCode: 1,
        modeLabel: 'commit',
        cliVersion,
        workdir,
        workdirRel,
        rawDiag,
        outputs,
        emitError,
        summaryPath,
      }),
    }
  }

  const genCheckRes = runCliSubcommand(cliPath, ['generate', '--check', '--dir', workdir], workdir, env, stdout, stderr)
  if (genCheckRes.error || genCheckRes.status === null || genCheckRes.status === 1) {
    const rawDiag =
      (genCheckRes.stderr || genCheckRes.stdout || '').trim() ||
      formatCommandFailure('everyharness generate --check failed', genCheckRes)
    return {
      done: true,
      result: reportCliFailure({
        exitCode: 1,
        modeLabel: 'commit',
        cliVersion,
        workdir,
        workdirRel,
        rawDiag,
        outputs,
        emitError,
        summaryPath,
      }),
    }
  }

  if (genCheckRes.status === 0) {
    const bumpCheckRes = runCliSubcommand(cliPath, ['bump', '--check', '--dir', workdir], workdir, env, stdout, stderr)
    if (bumpCheckRes.status === 0) {
      outputs.changed = 'false'
      outputs.committed = 'false'
      outputs['commit-sha'] = ''
      writeSummaryBlock(
        summaryPath,
        '### everyharness commit',
        'Clean (no changes to commit)',
        'commit',
        outputs['resolved-version'],
        workdirRel,
      )
      return { done: true, result: { exitCode: 0, outputs } }
    }
    if (bumpCheckRes.status === 3) {
      const bumpCmd = formatRemediationCmd(cliVersion, 'bump <version>', workdirRel)
      return {
        done: true,
        result: reportCliFailure({
          exitCode: 3,
          modeLabel: 'commit',
          cliVersion,
          workdir,
          workdirRel,
          rawDiag: (bumpCheckRes.stderr || bumpCheckRes.stdout || '').trim(),
          outputs,
          emitError,
          summaryPath,
          primaryAnnotation: {
            file: repoRelativePath(workdirRel, 'everyharness.yaml'),
            title: 'Release version mismatch',
            message: `Declared release.files versions disagree with everyharness.yaml. Run \`${bumpCmd}\` to align release files.`,
          },
          remediation: `Run \`${bumpCmd}\``,
        }),
      }
    }
    const rawDiag =
      (bumpCheckRes.stderr || bumpCheckRes.stdout || '').trim() ||
      formatCommandFailure('everyharness bump --check failed', bumpCheckRes)
    return {
      done: true,
      result: reportCliFailure({
        exitCode: 1,
        modeLabel: 'commit',
        cliVersion,
        workdir,
        workdirRel,
        rawDiag,
        outputs,
        emitError,
        summaryPath,
      }),
    }
  }

  return { done: false }
}

/**
 * Executes Spec §5 `mode: commit` flow: event routing, git preconditions,
 * pre-generation drift/freshness guard, regeneration + post-verification,
 * scoped staging, pre-push tree assertions, and `--force-with-lease` push.
 */
export async function runCommitMode({
  cliPath,
  cliVersion,
  workdir,
  workdirRel,
  drift,
  commitMessage,
  env,
  stdout,
  stderr,
  outputs,
  emitError,
  emitNotice,
  summaryPath,
}) {
  const eventName = (env.GITHUB_EVENT_NAME ?? '').trim()

  if (eventName === 'pull_request_target') {
    return failCommitStep(
      summaryPath,
      outputs,
      workdirRel,
      emitError,
      'Unsafe event context',
      'mode: commit refuses pull_request_target for security; use mode: check or trigger mode: commit on push.',
    )
  }

  const fallbackToReadOnlyCheck = async () => {
    emitNotice('Read-only event context; falling back to check mode')
    return await runCheckMode({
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
    })
  }

  if (eventName === 'merge_group') {
    return await fallbackToReadOnlyCheck()
  }

  if (eventName === 'pull_request') {
    const eventPath = (env.GITHUB_EVENT_PATH ?? '').trim()
    if (!eventPath) {
      return await fallbackToReadOnlyCheck()
    }
    let eventData
    try {
      eventData = JSON.parse(readFileSync(eventPath, 'utf8'))
    } catch (err) {
      return failCommitStep(
        summaryPath,
        outputs,
        workdirRel,
        emitError,
        'Invalid event payload',
        `Failed to read GITHUB_EVENT_PATH (${eventPath}): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const headRepo = eventData?.pull_request?.head?.repo?.full_name
    const repoName = (env.GITHUB_REPOSITORY ?? '').trim()
    if (!headRepo || !repoName || headRepo !== repoName) {
      return await fallbackToReadOnlyCheck()
    }
  }

  const gitCtx = resolveCommitGitContext({
    workdir,
    workdirRel,
    eventName,
    env,
    outputs,
    emitError,
    summaryPath,
  })
  if (!gitCtx.ok) {
    return gitCtx.result
  }
  const { gitRoot, toGitPath, branch, headSha } = gitCtx

  const preGuard = runCommitPreGenerateGuard({
    cliPath,
    cliVersion,
    workdir,
    workdirRel,
    drift,
    env,
    stdout,
    stderr,
    outputs,
    emitError,
    emitNotice,
    summaryPath,
  })
  if (preGuard.done) {
    return preGuard.result
  }

  // Capture prior manifest paths & pre-generate README content before running `generate`
  const manifestAbs = join(workdir, MANIFEST_REL_PATH)
  const priorPaths = []
  const priorExisted = new Set()
  if (existsSync(manifestAbs)) {
    const priorJson = JSON.parse(readFileSync(manifestAbs, 'utf8'))
    if (priorJson && typeof priorJson.files === 'object' && priorJson.files !== null && !Array.isArray(priorJson.files)) {
      for (const rel of Object.keys(priorJson.files)) {
        if (isSafePluginRelPath(workdir, rel)) {
          priorPaths.push(rel)
          if (pathExistsOrSymlink(join(workdir, rel))) {
            priorExisted.add(rel)
          }
        }
      }
    }
  }

  const readmeAbs = join(workdir, 'README.md')
  const readmeExistedBefore = pathExistsOrSymlink(readmeAbs) && !lstatSync(readmeAbs).isSymbolicLink()
  const readmeBefore = readmeExistedBefore ? readFileSync(readmeAbs, 'utf8') : null

  const genRes = runCliSubcommand(cliPath, ['generate', '--dir', workdir], workdir, env, stdout, stderr)
  if (genRes.error || genRes.status !== 0) {
    const rawDiag =
      (genRes.stderr || genRes.stdout || '').trim() || formatCommandFailure('everyharness generate failed', genRes)
    return reportCliFailure({
      exitCode: 1,
      modeLabel: 'commit',
      cliVersion,
      workdir,
      workdirRel,
      rawDiag,
      outputs,
      emitError,
      summaryPath,
    })
  }

  const postCheckRes = runCliSubcommand(cliPath, ['check', '--dir', workdir], workdir, env, stdout, stderr)
  if (postCheckRes.error || postCheckRes.status !== 0) {
    const code = postCheckRes.status === 2 || postCheckRes.status === 3 ? postCheckRes.status : 1
    const rawDiag =
      (postCheckRes.stderr || postCheckRes.stdout || '').trim() ||
      formatCommandFailure('everyharness check failed after generate', postCheckRes)
    return reportCliFailure({
      exitCode: code,
      modeLabel: 'commit',
      cliVersion,
      workdir,
      workdirRel,
      rawDiag,
      outputs,
      emitError,
      summaryPath,
    })
  }

  if (!pathExistsOrSymlink(manifestAbs) || lstatSync(manifestAbs).isSymbolicLink()) {
    throw new Error(`Expected non-symlink manifest at ${manifestAbs} after generate`)
  }
  const newManifest = JSON.parse(readFileSync(manifestAbs, 'utf8'))
  if (
    !newManifest ||
    typeof newManifest.files !== 'object' ||
    newManifest.files === null ||
    Array.isArray(newManifest.files)
  ) {
    throw new Error(`Invalid manifest JSON at ${manifestAbs} after generate`)
  }

  const newManifestPaths = Object.keys(newManifest.files)
  for (const rel of newManifestPaths) {
    if (!isSafePluginRelPath(workdir, rel)) {
      throw new Error(`Generated manifest contains unsafe path: ${rel}`)
    }
  }

  const prunedRelPaths = priorPaths
    .filter(
      (rel) =>
        !Object.prototype.hasOwnProperty.call(newManifest.files, rel) &&
        priorExisted.has(rel) &&
        !pathExistsOrSymlink(join(workdir, rel)),
    )
    .sort()

  const readmeAfter =
    pathExistsOrSymlink(readmeAbs) && !lstatSync(readmeAbs).isSymbolicLink()
      ? readFileSync(readmeAbs, 'utf8')
      : null
  const readmeChanged = readmeAfter !== null && readmeAfter !== readmeBefore

  const allowedSet = new Set()
  allowedSet.add(toGitPath('.everyharness/manifest.json'))
  for (const rel of prunedRelPaths) allowedSet.add(toGitPath(rel))
  for (const rel of newManifestPaths) allowedSet.add(toGitPath(rel))
  if (readmeChanged) allowedSet.add(toGitPath('README.md'))
  const allowedCommitPaths = [...allowedSet].sort()

  gitOrThrow(['add', '-A', '--', ...allowedCommitPaths], gitRoot, env, 'git add failed')

  const stagedCheck = runGit(['diff', '--cached', '--quiet'], gitRoot, env)
  if (stagedCheck.error || (stagedCheck.status !== 0 && stagedCheck.status !== 1)) {
    throw new Error(formatCommandFailure('Failed to check staged changes after git add', stagedCheck))
  }
  if (stagedCheck.status === 0) {
    outputs.changed = 'false'
    outputs.committed = 'false'
    outputs['commit-sha'] = ''
    writeSummaryBlock(
      summaryPath,
      '### everyharness commit',
      'Clean (no changes to commit)',
      'commit',
      outputs['resolved-version'],
      workdirRel,
    )
    return { exitCode: 0, outputs }
  }

  outputs.changed = 'true'

  const prunedGitPaths = prunedRelPaths.map((rel) => toGitPath(rel))
  const commitArgs = ['commit', '-m', commitMessage]
  if (prunedGitPaths.length > 0) {
    commitArgs.push('-m', `Pruned stale files:\n${prunedGitPaths.map((p) => `- ${p}`).join('\n')}`)
  }
  const botEnv = {
    ...env,
    GIT_AUTHOR_NAME: BOT_NAME,
    GIT_AUTHOR_EMAIL: BOT_EMAIL,
    GIT_COMMITTER_NAME: BOT_NAME,
    GIT_COMMITTER_EMAIL: BOT_EMAIL,
  }
  gitOrThrow(commitArgs, gitRoot, botEnv, 'git commit failed')

  // Pre-push assertions
  const parentSha = gitOrThrow(['rev-parse', '--verify', 'HEAD^'], gitRoot, env, 'git rev-parse HEAD^ failed').trim()
  if (parentSha !== headSha) {
    throw new Error(`Pre-push assertion failed: HEAD^ (${parentSha}) does not match expected headSha (${headSha}).`)
  }

  const diffTreeOut = gitOrThrow(
    ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD'],
    gitRoot,
    env,
    'git diff-tree HEAD failed',
  )
  const committedFiles = diffTreeOut.split('\0').filter(Boolean)
  const unexpectedPaths = committedFiles.filter((p) => !allowedSet.has(p))
  if (unexpectedPaths.length > 0) {
    throw new Error(`Pre-push assertion failed: commit includes unexpected path(s): ${unexpectedPaths.join(', ')}`)
  }

  const execPaths = Object.entries(newManifest.files)
    .filter(([, entry]) => entry?.executable === true)
    .map(([rel]) => toGitPath(rel))

  if (execPaths.length > 0) {
    const lsTreeOut = gitOrThrow(
      ['--literal-pathspecs', 'ls-tree', '-r', '-z', 'HEAD', '--', ...execPaths],
      gitRoot,
      env,
      'git ls-tree HEAD failed',
    )
    const treeModes = new Map()
    for (const rec of lsTreeOut.split('\0')) {
      if (!rec) continue
      const tabIdx = rec.indexOf('\t')
      if (tabIdx === -1) continue
      const mode = rec.slice(0, tabIdx).split(' ')[0]
      const gitPath = rec.slice(tabIdx + 1)
      treeModes.set(gitPath, mode)
    }
    for (const expectedGitPath of execPaths) {
      const actualMode = treeModes.get(expectedGitPath)
      if (actualMode !== '100755') {
        throw new Error(
          `Pre-push assertion failed: executable file "${expectedGitPath}" has git tree mode ${actualMode ?? 'missing'} instead of 100755`,
        )
      }
    }
  }

  const pushRes = runGit(
    ['push', `--force-with-lease=refs/heads/${branch}:${headSha}`, 'origin', `HEAD:refs/heads/${branch}`],
    gitRoot,
    env,
  )
  if (pushRes.stdout) stdout.write(pushRes.stdout)
  if (pushRes.stderr) stderr.write(pushRes.stderr)
  if (pushRes.error || pushRes.status !== 0) {
    const detail = formatCommandFailure('git push --force-with-lease failed', pushRes)
    const msg = `${detail}. This can happen due to concurrent branch updates on the remote, branch protection rules, or missing actions/checkout write credentials/permissions (e.g. contents: write or PAT/App token).`
    emitError({ title: 'Git push failed', message: msg })
    writeSummaryBlock(summaryPath, '### everyharness commit', 'Push failed', 'commit', outputs['resolved-version'], workdirRel, [
      '',
      '```',
      msg,
      '```',
    ])
    outputs.committed = 'false'
    outputs['commit-sha'] = ''
    return { exitCode: 1, outputs }
  }

  const newSha = gitOrThrow(['rev-parse', '--verify', 'HEAD'], gitRoot, env, 'git rev-parse HEAD failed').trim()
  outputs.changed = 'true'
  outputs.committed = 'true'
  outputs['commit-sha'] = newSha
  const summaryExtra = [
    `- **Branch:** \`${branch}\``,
    `- **Commit:** \`${newSha}\``,
    `- **Files committed:** ${committedFiles.length}`,
  ]
  if (prunedGitPaths.length > 0) {
    summaryExtra.push('', '#### Pruned stale files', '', ...prunedGitPaths.map((p) => `- \`${p}\``))
  }
  writeSummaryBlock(
    summaryPath,
    '### everyharness commit',
    'Committed and pushed',
    'commit',
    outputs['resolved-version'],
    workdirRel,
    summaryExtra,
  )
  return { exitCode: 0, outputs }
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

    if (mode === 'commit' && (env.GITHUB_EVENT_NAME ?? '').trim() === 'pull_request_target') {
      emitError({
        title: 'Unsafe event context',
        message:
          'mode: commit refuses pull_request_target for security; use mode: check or trigger mode: commit on push.',
      })
      return { exitCode: 1, outputs }
    }

    const versionInput = (env.INPUT_VERSION ?? '').trim()
    const workingDirInput = (env['INPUT_WORKING-DIRECTORY'] ?? '').trim() || '.'
    const commitMessage = (env['INPUT_COMMIT-MESSAGE'] ?? '').trim() || 'chore: regenerate everyharness files'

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
      return await runCommitMode({
        cliPath: resolved.cliPath,
        cliVersion: resolved.cliVersion,
        workdir: realWorkdir,
        workdirRel,
        drift,
        commitMessage,
        env,
        stdout,
        stderr,
        outputs,
        emitError,
        emitNotice,
        summaryPath: env.GITHUB_STEP_SUMMARY,
      })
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
