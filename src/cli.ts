#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { Command } from 'commander'
import { generate, checkGenerate, TOOL_VERSION, type CheckGenerateResult } from './generate.js'
import { validate } from './validate.js'
import { runCheck, type FullCheckResult } from './check.js'
import { MANIFEST_PATH, type DriftReport } from './manifest.js'
import { renderMatrix } from './matrix.js'
import { init } from './init.js'
import { importPlugin } from './import.js'
import { runTest, DEFAULT_IMAGE } from './test-command.js'
import { bumpVersion, bumpCheck, bumpAudit, type BumpResult, type CheckResult, type AuditResult } from './bump.js'
import { ConfigError } from './config.js'

const LABEL_WIDTH = 45

function label(path: string, field: string): string {
  return `${path} (${field})`.padEnd(LABEL_WIDTH)
}

function printCheck(result: CheckResult): void {
  console.log('Version check:\n')
  for (const file of result.files) {
    console.log(`  ${label(file.path, file.field)}  ${file.version ?? 'MISSING'}`)
  }
  console.log(`  ${label('everyharness.yaml', 'version')}  ${result.configVersion}`)
  console.log('')
  for (const path of result.staleGenerated) {
    console.log(`generated file stale: ${path}`)
  }
  if (result.drift) console.log('DRIFT DETECTED — versions or generated files are out of sync')
  else console.log(`All declared files are in sync at ${result.configVersion}`)
}

function printAudit(result: AuditResult): void {
  console.log(`Audit: scanning repo for version string '${result.version}'...\n`)
  if (result.clean) {
    console.log('No undeclared files contain the version string. All clear.')
    return
  }
  console.log(`UNDECLARED files containing '${result.version}':`)
  for (const finding of result.findings) {
    console.log(`  ${finding.path}:${finding.line}: ${finding.text}`)
  }
  console.log(
    '\nReview the above — if they should be bumped, add them to release.files; if they should be skipped, add them to release.audit.exclude.',
  )
}

function printBump(result: BumpResult): void {
  console.log(`Bumping to ${result.newVersion}...\n`)
  for (const file of result.files) {
    if (file.status === 'skipped') console.log(`  SKIP (missing): ${file.path}`)
    else console.log(`  ${label(file.path, file.field)}  ${file.oldVersion} -> ${result.newVersion}`)
  }
  console.log(`  ${label('everyharness.yaml', 'version')}  ${result.configOldVersion} -> ${result.newVersion}`)
  console.log('')
  for (const warning of result.generate.warnings) console.warn(`warning: ${warning}`)
  console.log(
    `Regenerated ${result.generate.files.length} files for ${result.generate.adaptersRun.length} harness(es)`,
  )
  console.log('')
  printAudit(result.audit)
}

const MAX_GITHUB_ANNOTATIONS = 10
const SCHEMA_FILE_PREFIX_RE = /^(\.claude-plugin\/plugin\.json|plugin\.json|mcp\.json)(?:\/[^:]*)?:\s*/
const escapeData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const escapeProp = (s: string) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')

function formatErrorAnnotation(opts: { file?: string; title?: string; message: string }): string {
  const props = [
    ...(opts.file ? [`file=${escapeProp(opts.file)}`] : []),
    ...(opts.title ? [`title=${escapeProp(opts.title)}`] : []),
  ]
  return `${props.length ? `::error ${props.join(',')}` : '::error'}::${escapeData(opts.message)}`
}

function writeStoppedStderr(lines: string[]): void {
  if (lines.length === 0) return
  const body = lines.join('\n')
  let token = ''
  while (!token || body.includes(token)) token = randomBytes(16).toString('hex')
  process.stderr.write(`::stop-commands::${token}\n${body}\n::${token}::\n`)
}

function tryRealpath(p: string): string {
  try { return realpathSync(p) } catch { return resolve(p) }
}

function resolveGithubDirPrefix(dir: string): string {
  const rel = relative(tryRealpath(process.cwd()), tryRealpath(dir)).split(sep).join('/')
  return !rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel) ? '' : rel
}

const prefixedFile = (dirPrefix: string, relPath: string) => (dirPrefix ? `${dirPrefix}/${relPath}` : relPath)

interface CheckDiagnostic {
  file: string
  title: string
  line: string
}

function buildDriftDiagnostics(drift: DriftReport): CheckDiagnostic[] {
  return [
    ...drift.modified.map((p) => ({ file: p, title: 'Generated file drifted', line: `drift: ${p} was modified after generation (regenerate, or move the change into harnesses.<name>.manifest)` })),
    ...drift.missing.map((p) => ({ file: p, title: 'Generated file missing', line: `drift: ${p} is recorded in the manifest but missing from disk (run \`everyharness generate\` to restore it)` })),
  ]
}

function printDriftErrors(drift: DriftReport): void {
  for (const d of buildDriftDiagnostics(drift)) console.error(d.line)
}

function generateStaleLines(result: CheckGenerateResult): string[] {
  const lines: string[] = []
  if (result.missingManifest) lines.push(`stale: missing generation manifest (${MANIFEST_PATH}) (run \`everyharness generate\`)`)
  else if (result.manifestMismatch) lines.push(`stale: ${MANIFEST_PATH} entries do not match expected generation (run \`everyharness generate\`)`)
  for (const p of result.added) lines.push(`stale: ${p} needs to be generated (run \`everyharness generate\`)`)
  for (const p of result.modified) lines.push(`stale: ${p} is out of date (run \`everyharness generate\`)`)
  for (const p of result.pruned) lines.push(`stale: ${p} would be pruned (run \`everyharness generate\`)`)
  if (result.readmeOutdated) lines.push('stale: README.md install section is out of date (run `everyharness generate`)')
  return lines
}

function buildVersionDiagnostics(bump: CheckResult): CheckDiagnostic[] {
  if (!bump.drift) return []
  return bump.files.flatMap((file) => {
    if (file.version === undefined) {
      return [{ file: file.path, title: 'Version mismatch', line: `version: ${file.path} (${file.field}) is missing (expected ${bump.configVersion})` }]
    }
    if (file.version !== bump.configVersion) {
      return [{ file: file.path, title: 'Version mismatch', line: `version: ${file.path} (${file.field}) is ${file.version}, expected ${bump.configVersion} (run \`everyharness bump ${bump.configVersion}\`)` }]
    }
    return []
  })
}

const program = new Command()

program
  .name('everyharness')
  .description('Generate a coding-agent plugin for every harness from one config file')
  .version(TOOL_VERSION)

program
  .command('init')
  .description('Scaffold a new plugin with everyharness.yaml and getting-started skill')
  .option('--dir <path>', 'plugin root directory', '.')
  .option('--force', 're-scaffold the config only (never deletes user files)', false)
  .action((opts: { dir: string; force: boolean }) => {
    const result = init(opts.dir, { force: opts.force })
    for (const path of result.created) console.log(`created: ${path}`)
    console.log(`Generated ${result.generated} files for initialization`)
    console.log('Next: edit everyharness.yaml, then re-run everyharness generate')
  })

program
  .command('import')
  .description('Convert a Claude-format plugin (.claude-plugin/plugin.json) into everyharness.yaml')
  .option('--dir <path>', 'plugin root directory', '.')
  .action((opts: { dir: string }) => {
    const result = importPlugin(opts.dir)
    for (const item of result.found) console.log(`found: ${item}`)
    for (const warning of result.warnings) console.warn(`warning: ${warning}`)
    console.log(
      'Wrote everyharness.yaml — review it, then run everyharness generate. Note: generate will report conflicts with your existing hand-maintained harness files (e.g. .claude-plugin/plugin.json); after reviewing, re-run with --force to let everyharness own them. If your repo has a README.md, adding <!-- everyharness:install:start --> and <!-- everyharness:install:end --> markers lets `generate` inject the install matrix.',
    )
  })

program
  .command('generate')
  .description('Generate per-harness plugin files from everyharness.yaml')
  .option('--dir <path>', 'plugin root directory', '.')
  .option('--force', 'overwrite existing files not created by everyharness', false)
  .option('--check', 'check whether generated files and manifest are up to date without writing', false)
  .action((opts: { dir: string; force: boolean; check: boolean }) => {
    if (opts.check && opts.force) {
      throw new ConfigError('generate: --check and --force cannot be used together')
    }
    if (opts.check) {
      const result = checkGenerate(opts.dir)
      for (const warning of result.warnings) console.warn(`warning: ${warning}`)
      if (!result.fresh) {
        for (const line of generateStaleLines(result)) console.error(line)
        process.exit(3)
      }
      console.log('generate --check: fresh')
      return
    }
    const result = generate(opts.dir, undefined, { force: opts.force })
    for (const warning of result.warnings) console.warn(`warning: ${warning}`)
    if (result.pruned.length > 0) {
      for (const path of result.pruned) console.log(`pruned: ${path}`)
      console.log(`Pruned ${result.pruned.length} stale file(s)`)
    }
    console.log(
      `Generated ${result.files.length} files for ${result.adaptersRun.length} harness(es): ${result.adaptersRun.join(', ')}`,
    )
    if (result.readmeInjected) console.log('README.md install section updated')
  })

program
  .command('validate')
  .description('Check generated files for drift and schema violations')
  .option('--dir <path>', 'plugin root directory', '.')
  .action((opts: { dir: string }) => {
    const result = validate(opts.dir)
    printDriftErrors(result.drift)
    for (const err of result.schemaErrors) console.error(`schema: ${err}`)
    if (!result.drift.clean) process.exit(3)
    if (result.schemaErrors.length > 0) process.exit(2)
    console.log('validate: clean')
  })

program
  .command('check')
  .description('Run validate, version check, and in-memory generate --check')
  .option('--dir <path>', 'plugin root directory', '.')
  .option('--format <format>', 'output format: text | github', 'text')
  .action((opts: { dir: string; format: string }) => {
    if (opts.format !== 'text' && opts.format !== 'github') {
      throw new ConfigError(`check: invalid --format "${opts.format}": expected "text" or "github"`)
    }
    const isGithub = opts.format === 'github'
    let result: FullCheckResult
    try {
      result = runCheck(opts.dir)
    } catch (error) {
      if (isGithub && error instanceof ConfigError) {
        writeStoppedStderr([`error: ${error.message}`])
        process.stdout.write(`${formatErrorAnnotation({ title: 'Configuration error', message: error.message })}\n`)
        process.exit(1)
      }
      throw error
    }

    const warnings = result.generate.warnings.map((w) => `warning: ${w}`)
    const driftDiags = buildDriftDiagnostics(result.validate.drift)
    const verDiags = buildVersionDiagnostics(result.bump)
    const staleLines = result.generate.fresh ? [] : generateStaleLines(result.generate)
    const schemaLines = result.validate.schemaErrors.map((err) => `schema: ${err}`)

    if (!isGithub) {
      for (const line of warnings) console.warn(line)
      if (result.exitCode === 0) { console.log('check: clean'); return }
      for (const line of [...driftDiags.map((d) => d.line), ...verDiags.map((d) => d.line), ...staleLines, ...schemaLines]) console.error(line)
      process.exit(result.exitCode)
    }

    if (result.exitCode === 0) { writeStoppedStderr(warnings); console.log('check: clean'); return }
    writeStoppedStderr([...warnings, ...driftDiags.map((d) => d.line), ...verDiags.map((d) => d.line), ...staleLines, ...schemaLines])

    const dirPrefix = resolveGithubDirPrefix(opts.dir)
    const annotations: Array<{ file?: string; title?: string; message: string }> = [
      ...driftDiags.map((d) => ({ file: prefixedFile(dirPrefix, d.file), title: d.title, message: d.line })),
      ...verDiags.map((d) => ({ file: prefixedFile(dirPrefix, d.file), title: d.title, message: d.line })),
    ]
    if (!result.generate.fresh) {
      const dirFlag = dirPrefix ? ` --dir ${dirPrefix}` : ''
      annotations.push({
        file: prefixedFile(dirPrefix, 'everyharness.yaml'),
        title: 'Stale generated files',
        message: `${staleLines.length} stale generated item${staleLines.length === 1 ? '' : 's'} out of date. Run \`npx everyharness@${TOOL_VERSION} generate${dirFlag}\` to update.`,
      })
    }
    for (const err of result.validate.schemaErrors) {
      const match = SCHEMA_FILE_PREFIX_RE.exec(err)
      annotations.push({ file: match ? prefixedFile(dirPrefix, match[1]) : undefined, title: 'Schema validation error', message: `schema: ${err}` })
    }
    for (const ann of annotations.slice(0, MAX_GITHUB_ANNOTATIONS)) process.stdout.write(`${formatErrorAnnotation(ann)}\n`)
    process.exit(result.exitCode)
  })

program
  .command('matrix')
  .description('Show which components each harness supports')
  .action(() => {
    process.stdout.write(renderMatrix())
  })

program
  .command('test')
  .description(
    'Run container-backed offline install checks against a generated plugin: parse every harness manifest, then really install the plugin into each harness CLI and assert it enumerates the skills',
  )
  .option('--dir <path>', 'plugin root directory', '.')
  .option('--image <ref>', 'container image to run checks in', DEFAULT_IMAGE)
  .action(async (opts: { dir: string; image: string }) => {
    const result = await runTest(opts.dir, { image: opts.image })
    if (result.exitCode !== 0) process.exit(result.exitCode)
  })

program
  .command('bump')
  .argument('[version]', 'new semver version to set across everyharness.yaml and declared release.files')
  .description(
    'Bump the plugin version and regenerate. Replaces per-repo bump scripts. ' +
      '--check reports drift (exit 3), --audit scans for undeclared version strings (exit 0). ' +
      'Give exactly one of <version>, --check, or --audit.',
  )
  .option('--check', 'report current versions and detect drift', false)
  .option('--audit', 'scan the repo for undeclared occurrences of the current version', false)
  .option('--dir <path>', 'plugin root directory', '.')
  .action((version: string | undefined, opts: { check: boolean; audit: boolean; dir: string }) => {
    const modes = [version !== undefined, opts.check, opts.audit].filter(Boolean).length
    if (modes !== 1) {
      throw new ConfigError('bump: give exactly one of <version>, --check, or --audit')
    }
    if (opts.check) {
      const result = bumpCheck(opts.dir)
      printCheck(result)
      if (result.drift) process.exit(3)
      return
    }
    if (opts.audit) {
      printAudit(bumpAudit(opts.dir))
      return
    }
    printBump(bumpVersion(opts.dir, version as string))
  })

program.parseAsync().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`error: ${error.message}`)
    process.exit(1)
  }
  console.error(error)
  process.exit(1)
})
