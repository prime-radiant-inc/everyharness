import { rmSync, rmdirSync, readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildModel, type PluginModel } from './model.js'
import { resolveSafePath, writeFileSet, type FileSet, type GeneratedFile } from './fileset.js'
import {
  MANIFEST_PATH,
  buildManifest,
  compareManifestEntries,
  saveManifest,
  loadManifest,
  sha256,
  type GenerationManifest,
} from './manifest.js'
import { adapters, type HarnessAdapter } from './adapters/index.js'
import { emitDocs, injectReadme } from './docs-emit.js'
import { ConfigError, type EveryharnessConfig } from './config.js'

export const TOOL_VERSION = '1.0.1'

export interface GenerateResult {
  files: FileSet
  warnings: string[]
  adaptersRun: string[]
  pruned: string[]
  readmeInjected: boolean
}

export interface CheckGenerateResult {
  fresh: boolean
  missingManifest: boolean
  added: string[]
  modified: string[]
  pruned: string[]
  manifestMismatch: boolean
  readmeOutdated: boolean
  priorTool?: string
  expectedTool: string
  warnings: string[]
}

function isSourcePath(path: string, config: EveryharnessConfig): boolean {
  if (path === 'everyharness.yaml') return true
  if (path === config.components.hooks || path === config.components.mcp) return true
  const { skills, commands, agents } = config.components
  if (path === skills || path.startsWith(`${skills}/`)) return true
  // commands/agents source files are always .md; adapters may emit
  // non-.md siblings into the same directory (e.g. Gemini's TOML commands)
  // without risking a source clobber.
  for (const dir of [commands, agents]) {
    if (path.endsWith('.md') && (path === dir || path.startsWith(`${dir}/`))) return true
  }
  return false
}

// Merges one owner's emitted files into the accumulated byPath map: rejects
// a file that would clobber a source path, dedupes byte-identical
// collisions across owners, and rejects differing-content collisions.
// Shared by the adapter emission loop and the docs stage below so both go
// through the exact same collision rules.
function mergeFiles(
  byPath: Map<string, { owner: string; file: GeneratedFile }>,
  owner: string,
  files: GeneratedFile[],
  config: EveryharnessConfig,
): void {
  for (const file of files) {
    if (isSourcePath(file.path, config)) {
      throw new ConfigError(`adapter "${owner}" would overwrite source file ${file.path}`)
    }
    const existing = byPath.get(file.path)
    if (existing) {
      const identical =
        existing.file.content === file.content && Boolean(existing.file.executable) === Boolean(file.executable)
      if (!identical) {
        throw new ConfigError(`adapters "${existing.owner}" and "${owner}" both emit ${file.path}`)
      }
      continue // identical content: dedupe silently
    }
    byPath.set(file.path, { owner, file })
  }
}

function computeGeneration(
  root: string,
  adapterList: HarnessAdapter[],
): { model: PluginModel; active: HarnessAdapter[]; files: FileSet; warnings: string[] } {
  const model = buildModel(root)
  const excluded = new Set(model.config.harnesses.exclude)
  const active = adapterList.filter((a) => !excluded.has(a.name))

  const warnings: string[] = []
  const byPath = new Map<string, { owner: string; file: GeneratedFile }>()
  for (const adapter of active) {
    const result = adapter.emit(model)
    mergeFiles(byPath, adapter.name, result.files, model.config)
    warnings.push(...result.warnings.map((w) => `[${adapter.name}] ${w}`))
  }
  mergeFiles(byPath, 'docs', emitDocs(model, active), model.config)
  return { model, active, files: [...byPath.values()].map((v) => v.file), warnings }
}

function warnStrayMcpJson(
  root: string,
  config: EveryharnessConfig,
  files: FileSet,
  prior: GenerationManifest | undefined,
  warnings: string[],
): void {
  // A plain `mcp.json` at the plugin root is the Agent Plugins 1.0 on-disk
  // name, not everyharness's MCP source default (`.mcp.json`). If one is
  // sitting there unrecognized — not something an adapter emitted this run,
  // and not already known from a prior generation (in which case it's either
  // legitimately ours or about to be pruned as stale below) — it's very
  // likely a misnamed source config the user meant to write to `.mcp.json`.
  // Only applies when the user hasn't customized components.mcp away from
  // that default; an explicit `components.mcp: mcp.json` means this path IS
  // the intended source, not a stray file.
  if (config.components.mcp !== '.mcp.json') return
  const strayAbs = resolve(root, 'mcp.json')
  const inNewFiles = files.some((f) => f.path === 'mcp.json')
  const inPriorManifest = prior !== undefined && Object.prototype.hasOwnProperty.call(prior.files, 'mcp.json')
  if (!inNewFiles && !inPriorManifest && existsSync(strayAbs) && statSync(strayAbs).isFile()) {
    warnings.push(
      'found mcp.json at the plugin root; the source MCP default is .mcp.json — rename it if it is your MCP config',
    )
  }
}

function checkUnownedConflicts(
  root: string,
  files: FileSet,
  prior: GenerationManifest | undefined,
): void {
  // Refuse to clobber files that already exist on disk but weren't produced by a
  // prior everyharness run — e.g. a hand-written GEMINI.md dropped in before the
  // first `generate`. A file absent from the prior manifest (or with no prior
  // manifest at all) is only a conflict if its content actually differs from what
  // we're about to write; byte-identical files are left alone so a first run
  // right after cloning a repo that already contains generated output succeeds.
  // Note: when the manifest is unreadable, prior is undefined here too, so every
  // pre-existing generated file looks "not created by everyharness" to the check
  // below. Its byte-identical allowance still lets unchanged files pass without
  // --force; files that actually differ correctly require --force, since we can
  // no longer tell "known-generated but hand-edited" apart from "genuinely
  // user-authored" once the manifest recording that is gone.
  const conflicts: string[] = []
  for (const file of files) {
    const abs = resolve(root, file.path)
    if (!existsSync(abs)) continue
    if (prior && Object.prototype.hasOwnProperty.call(prior.files, file.path)) continue
    if (readFileSync(abs, 'utf8') === file.content) continue
    conflicts.push(file.path)
  }

  if (conflicts.length > 0) {
    // package.json is npm-standard, hand-authored territory for most
    // projects, and everyharness doesn't merge into it -- generate() only
    // ever emits a full replacement (opencode/pi's nodePackageManifest).
    // Point the user at the two actual ways out instead of leaving them to
    // guess why --force means "lose your package.json".
    const packageJsonNote = conflicts.includes('package.json')
      ? ' — note: package.json merging is not yet supported; either exclude the opencode and pi adapters (harnesses.exclude) or move your package.json fields into the generated one manually. --force will REPLACE your package.json entirely.'
      : ''
    throw new ConfigError(
      `refusing to overwrite existing file(s) not created by everyharness: ${conflicts.join(', ')} (run \`everyharness generate --force\` to overwrite)${packageJsonNote}`,
    )
  }
}

function findPrunableFiles(
  rootAbs: string,
  prior: GenerationManifest | undefined,
  files: FileSet,
  warnings: string[],
): Array<{ path: string; abs: string }> {
  if (!prior) return []
  const newPaths = new Set(files.map((f) => f.path))
  const prunable: Array<{ path: string; abs: string }> = []

  for (const [path, entry] of Object.entries(prior.files)) {
    if (newPaths.has(path)) continue

    // Skip and warn if path is unsafe (absolute or escapes root)
    const abs = resolveSafePath(rootAbs, path)
    if (!abs) {
      warnings.push(`ignoring manifest entry with unsafe path ${path}`)
      continue
    }

    if (!existsSync(abs)) continue
    if (sha256(readFileSync(abs, 'utf8')) === entry.sha256) {
      prunable.push({ path, abs })
    } else {
      warnings.push(`stale generated file ${path} was hand-modified; delete it or move changes into everyharness.yaml`)
    }
  }
  return prunable
}

export function generate(
  root: string,
  adapterList: HarnessAdapter[] = adapters,
  opts: { force?: boolean } = {},
): GenerateResult {
  const { model, active, files, warnings } = computeGeneration(root, adapterList)

  // A corrupt manifest shouldn't dead-end generate the way it does validate:
  // recover by treating this run as if there were no prior manifest at all, and
  // skip pruning (we have no record of what to prune). validate() still fails
  // loudly on the same corruption — regenerating is the recovery path.
  let prior: GenerationManifest | undefined
  try {
    prior = loadManifest(root)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    warnings.push(`ignoring unreadable generation manifest (${e.message}); skipping prune for this run`)
    prior = undefined
  }
  const rootAbs = resolve(root)

  warnStrayMcpJson(root, model.config, files, prior, warnings)
  if (!opts.force) {
    checkUnownedConflicts(root, files, prior)
  }

  const pruned: string[] = []
  for (const { path, abs } of findPrunableFiles(rootAbs, prior, files, warnings)) {
    rmSync(abs)
    pruned.push(path)
    let parent = dirname(abs)
    while (resolve(parent) !== rootAbs && existsSync(parent) && readdirSync(parent).length === 0) {
      rmdirSync(parent)
      parent = dirname(parent)
    }
  }

  writeFileSet(root, files)
  saveManifest(root, files, TOOL_VERSION)

  // README.md is a user file (never a GeneratedFile, never manifest-tracked),
  // so its injection runs after everything else is written and on its own path.
  const readme = injectReadme(root, model, active)
  if (readme.warning) warnings.push(readme.warning)

  return { files, warnings, adaptersRun: active.map((a) => a.name), pruned, readmeInjected: readme.injected }
}

export function checkGenerate(
  root: string,
  adapterList: HarnessAdapter[] = adapters,
  opts: { checkExecBit?: boolean } = {},
): CheckGenerateResult {
  const { model, active, files, warnings } = computeGeneration(root, adapterList)
  const rootAbs = resolve(root)
  // Unlike generate() (which recovers from a corrupt manifest by rewriting it),
  // checkGenerate() lets ConfigError propagate (exit 1) so corrupt JSON is
  // flagged as a broken manifest (matching validate) rather than routine staleness.
  const prior = loadManifest(root)

  warnStrayMcpJson(root, model.config, files, prior, warnings)
  checkUnownedConflicts(root, files, prior)

  const expected = buildManifest(files, TOOL_VERSION)
  const missingManifest = prior === undefined
  const manifestMismatch =
    prior !== undefined &&
    (prior.schema !== expected.schema || !isDeepStrictEqual(prior.files, expected.files))

  const comparison = compareManifestEntries(root, expected.files, opts)
  const added = [...comparison.missing].sort()
  const modified = [...comparison.modified].sort()
  const pruned = findPrunableFiles(rootAbs, prior, files, warnings)
    .map((item) => item.path)
    .sort()

  const readme = injectReadme(root, model, active, { dryRun: true })
  if (readme.warning) warnings.push(readme.warning)
  const readmeOutdated = readme.injected

  const fresh =
    !missingManifest &&
    !manifestMismatch &&
    added.length === 0 &&
    modified.length === 0 &&
    pruned.length === 0 &&
    !readmeOutdated

  return {
    fresh,
    missingManifest,
    added,
    modified,
    pruned,
    manifestMismatch,
    readmeOutdated,
    priorTool: prior?.tool,
    expectedTool: expected.tool,
    warnings,
  }
}

const TOOL_SEMVER_RE = /^everyharness@(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/

export function isOlderToolVersion(priorTool: string, expectedTool: string): boolean {
  const prior = TOOL_SEMVER_RE.exec(priorTool)
  const expected = TOOL_SEMVER_RE.exec(expectedTool)
  if (!prior || !expected) return false
  for (let i = 1; i <= 3; i++) {
    const a = Number(prior[i])
    const b = Number(expected[i])
    if (a !== b) return a < b
  }
  return Boolean(prior[4]) && !expected[4]
}

export function formatStaleLines(result: CheckGenerateResult): string[] {
  const lines: string[] = []
  const hasFileDiffs = result.added.length > 0 || result.modified.length > 0 || result.pruned.length > 0
  if (result.missingManifest) {
    lines.push(`stale: missing generation manifest (${MANIFEST_PATH}) (run \`everyharness generate\`)`)
  } else if (result.manifestMismatch && !hasFileDiffs) {
    lines.push(`stale: ${MANIFEST_PATH} entries do not match expected generation (run \`everyharness generate\`)`)
  }
  for (const p of result.added) {
    lines.push(`stale: ${p} needs to be generated (run \`everyharness generate\`)`)
  }
  for (const p of result.modified) {
    lines.push(`stale: ${p} is out of date (run \`everyharness generate\`)`)
  }
  for (const p of result.pruned) {
    lines.push(`stale: ${p} would be pruned (run \`everyharness generate\`)`)
  }
  if (result.readmeOutdated) {
    lines.push('stale: README.md install section is out of date (run `everyharness generate`)')
  }
  if (lines.length > 0 && result.priorTool && result.priorTool !== result.expectedTool) {
    const advice = isOlderToolVersion(result.priorTool, result.expectedTool)
      ? ` (run \`npx ${result.expectedTool} generate\`)`
      : ''
    lines.push(`stale: manifest was generated with ${result.priorTool}, current CLI is ${result.expectedTool}${advice}`)
  }
  return lines
}
