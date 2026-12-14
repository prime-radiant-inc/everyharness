import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { validate, type ValidateResult } from './validate.js'
import { checkReleaseVersions, type ReleaseVersionCheckResult } from './bump.js'
import {
  checkGenerate,
  formatStaleLines,
  isOlderToolVersion,
  type CheckGenerateResult,
} from './generate.js'
import { MANIFEST_PATH, type DriftReport } from './manifest.js'
import type { ConfigError } from './config.js'

export interface FullCheckResult {
  exitCode: 0 | 2 | 3
  validate: ValidateResult
  bump: ReleaseVersionCheckResult
  generate: CheckGenerateResult
}

export interface CheckDiagnostic {
  file: string
  title: string
  line: string
}

export interface FormattedCheckReport {
  warnings: string[]
  stdout: string[]
  stderr: string[]
}

const EMPTY_VALIDATE: ValidateResult = {
  drift: { missing: [], modified: [], clean: true },
  schemaErrors: [],
  schemaDiagnostics: [],
  ok: true,
}

// Static per-adapter capability notices emitted by `computeGeneration`
// ("hooks are not emitted for ...", "commands are excluded from ...").
// Suppress only these in `check` so CI logs stay quiet on clean plugins while
// preserving both generate-level warnings and config-dependent adapter warnings
// (dropped MCP servers/env keys, unsupported kimi bootstrap mode, etc.).
const STATIC_CAPABILITY_WARNING_RE =
  /^\[[a-z0-9.-]+\] (?:(?:user )?hooks|commands|agents|mcp servers|agent tool restrictions) are (?:not (?:emitted|translated|supported)|excluded from the Agent Plugins 1\.0 spec)/

export function runCheck(root: string): FullCheckResult {
  const generateResult = checkGenerate(root)
  const bumpResult = checkReleaseVersions(root)
  const validateResult = generateResult.missingManifest ? EMPTY_VALIDATE : validate(root)
  const hasDriftOrStale = !validateResult.drift.clean || bumpResult.drift || !generateResult.fresh
  const exitCode: 0 | 2 | 3 = hasDriftOrStale
    ? 3
    : validateResult.schemaErrors.length > 0
      ? 2
      : 0

  return {
    exitCode,
    validate: validateResult,
    bump: bumpResult,
    generate: generateResult,
  }
}

export function buildDriftDiagnostics(drift: DriftReport): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = []
  for (const path of drift.modified) {
    diagnostics.push({
      file: path,
      title: 'Generated file drifted',
      line: `drift: ${path} was modified after generation (regenerate, or move the change into harnesses.<name>.manifest)`,
    })
  }
  for (const path of drift.missing) {
    diagnostics.push({
      file: path,
      title: 'Generated file missing',
      line: `drift: ${path} is recorded in the manifest but missing from disk (run \`everyharness generate\` to restore it)`,
    })
  }
  return diagnostics
}

function buildVersionDiagnostics(bump: ReleaseVersionCheckResult): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = []
  for (const file of bump.files) {
    if (file.version === undefined) {
      diagnostics.push({
        file: file.path,
        title: 'Version mismatch',
        line: `version: ${file.path} is missing (expected ${bump.configVersion} at ${file.field})`,
      })
    } else if (file.version !== bump.configVersion) {
      diagnostics.push({
        file: file.path,
        title: 'Version mismatch',
        line: `version: ${file.path} (${file.field}) is ${file.version}, expected ${bump.configVersion} (run \`everyharness bump ${bump.configVersion}\`)`,
      })
    }
  }
  return diagnostics
}

function escapeWorkflowData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function escapeWorkflowProp(value: string): string {
  return escapeWorkflowData(value).replace(/:/g, '%3A').replace(/,/g, '%2C')
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ')
}

function formatErrorAnnotation(opts: { file?: string; title?: string; message: string }): string {
  const props: string[] = []
  if (opts.file) props.push(`file=${escapeWorkflowProp(opts.file)}`)
  if (opts.title) props.push(`title=${escapeWorkflowProp(opts.title)}`)
  const header = props.length > 0 ? `::error ${props.join(',')}` : '::error'
  return `${header}::${escapeWorkflowData(opts.message)}`
}

function tryRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function relativeIfInside(base: string, target: string): string | undefined {
  const rel = relative(base, target)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined
  }
  return rel.split(sep).join('/')
}

export function resolveAnnotationFile(dir: string, relPath: string, workspace?: string): string {
  const absTarget = resolve(tryRealpath(dir), relPath)
  if (workspace) {
    const relWorkspace = relativeIfInside(tryRealpath(workspace), absTarget)
    if (relWorkspace) return relWorkspace
  }
  const relCwd = relativeIfInside(tryRealpath(process.cwd()), absTarget)
  if (relCwd) return relCwd
  return absTarget
}

export function formatGithubConfigError(
  error: ConfigError,
  opts: { dir: string; workspace?: string },
): FormattedCheckReport {
  let file: string | undefined
  if (error.message.includes(MANIFEST_PATH) && existsSync(join(opts.dir, MANIFEST_PATH))) {
    file = resolveAnnotationFile(opts.dir, MANIFEST_PATH, opts.workspace)
  } else if (existsSync(join(opts.dir, 'everyharness.yaml'))) {
    file = resolveAnnotationFile(opts.dir, 'everyharness.yaml', opts.workspace)
  }
  return {
    warnings: [],
    stdout: [formatErrorAnnotation({ file, title: 'Configuration error', message: error.message })],
    stderr: [singleLine(`error: ${error.message}`)],
  }
}

function countStaleItems(result: CheckGenerateResult): number {
  const fileCount =
    result.added.length +
    result.modified.length +
    result.pruned.length +
    (result.readmeOutdated ? 1 : 0)
  if (fileCount > 0) return fileCount
  return result.missingManifest || result.manifestMismatch ? 1 : 0
}

function formatDirFlag(dirRel: string | undefined): string {
  if (!dirRel) return ''
  return /\s/.test(dirRel) ? ` --dir "${dirRel}"` : ` --dir ${dirRel}`
}

export function formatCheckReport(
  result: FullCheckResult,
  opts: { dir: string; format: 'text' | 'github'; workspace?: string },
): FormattedCheckReport {
  const isGithub = opts.format === 'github'
  const warnings = result.generate.warnings
    .filter((w) => !STATIC_CAPABILITY_WARNING_RE.test(w))
    .map((w) => {
      const line = `warning: ${w}`
      return isGithub ? singleLine(line) : line
    })

  if (result.exitCode === 0) {
    return { warnings, stdout: ['check: clean'], stderr: [] }
  }

  const driftDiags = buildDriftDiagnostics(result.validate.drift)
  const versionDiags = buildVersionDiagnostics(result.bump)

  // Hand-edited or deleted generated files are already reported by `validate`
  // as `drift:`; exclude those paths from `stale:` so one edit isn't reported twice.
  const driftModified = new Set(result.validate.drift.modified)
  const driftMissing = new Set(result.validate.drift.missing)
  const staleFiltered: CheckGenerateResult = {
    ...result.generate,
    added: result.generate.added.filter((p) => !driftMissing.has(p)),
    modified: result.generate.modified.filter((p) => !driftModified.has(p)),
  }
  const staleLines = result.generate.fresh ? [] : formatStaleLines(staleFiltered)
  const schemaLines = result.validate.schemaErrors.map((err) => `schema: ${err}`)

  // Plain-text diagnostics go to stderr for readable job logs; in `--format github`
  // we also emit `::error` workflow commands on stdout for inline PR annotations.
  const rawErrorLines = [
    ...driftDiags.map((d) => d.line),
    ...versionDiags.map((d) => d.line),
    ...staleLines,
    ...schemaLines,
  ]
  const stderr = rawErrorLines.map((line) => (isGithub ? singleLine(line) : line))

  if (!isGithub) {
    return { warnings, stdout: [], stderr }
  }

  const absDir = tryRealpath(opts.dir)
  const dirRel =
    (opts.workspace ? relativeIfInside(tryRealpath(opts.workspace), absDir) : undefined) ??
    relativeIfInside(tryRealpath(process.cwd()), absDir)
  const dirFlag = formatDirFlag(dirRel)
  const toFile = (relPath: string) => resolveAnnotationFile(opts.dir, relPath, opts.workspace)

  // Emit version, stale-summary, and schema annotations before per-file drift
  // so large drift doesn't push higher-level errors past GitHub's 10-error step cap.
  const annotations: Array<{ file?: string; title?: string; message: string }> = []
  for (const d of versionDiags) {
    annotations.push({ file: toFile(d.file), title: d.title, message: d.line })
  }
  const staleCount = result.generate.fresh ? 0 : countStaleItems(staleFiltered)
  if (staleCount > 0) {
    const priorTool = result.generate.priorTool
    const expectedTool = result.generate.expectedTool
    const hasSkew = Boolean(priorTool && priorTool !== expectedTool)
    const canUpgrade = Boolean(priorTool && isOlderToolVersion(priorTool, expectedTool))
    const noun = staleCount === 1 ? 'item' : 'items'
    const skewNote = hasSkew ? ` (manifest built with ${priorTool}, current CLI is ${expectedTool})` : ''
    const advice = hasSkew && !canUpgrade
      ? ''
      : ` Run \`${canUpgrade ? `npx ${expectedTool} generate${dirFlag}` : `everyharness generate${dirFlag}`}\` to update.`
    annotations.push({
      file: toFile('everyharness.yaml'),
      title: 'Stale generated files',
      message: `${staleCount} generated ${noun} out of date${skewNote}.${advice}`,
    })
  }
  for (const d of result.validate.schemaDiagnostics) {
    annotations.push({
      file: toFile(d.file),
      title: 'Schema validation error',
      message: `schema: ${d.message}`,
    })
  }
  for (const d of driftDiags) {
    annotations.push({ file: toFile(d.file), title: d.title, message: d.line })
  }

  return {
    warnings,
    stdout: annotations.map(formatErrorAnnotation),
    stderr,
  }
}
