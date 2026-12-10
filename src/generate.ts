import { rmSync, rmdirSync, readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { buildModel, type PluginModel } from './model.js'
import { writeFileSet, type FileSet, type GeneratedFile } from './fileset.js'
import {
  MANIFEST_PATH,
  buildManifest,
  saveManifest,
  loadManifest,
  sha256,
  type GenerationManifest,
  type ManifestEntry,
} from './manifest.js'
import { adapters, type HarnessAdapter } from './adapters/index.js'
import { emitDocs, injectReadme } from './docs-emit.js'
import { ConfigError, type EveryharnessConfig } from './config.js'

export const TOOL_VERSION = '1.1.0'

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

function resolveSafe(rootAbs: string, relPath: string): string | undefined {
  if (!relPath || isAbsolute(relPath)) return undefined
  const abs = resolve(rootAbs, relPath)
  return abs.startsWith(rootAbs + sep) ? abs : undefined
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
  ownedFiles: Record<string, ManifestEntry>,
  hasPrior: boolean,
  warnings: string[],
): void {
  // A plain `mcp.json` at the plugin root is the Agent Plugins 1.0 on-disk
  // name, not everyharness's MCP source default (`.mcp.json`).
  if (config.components.mcp !== '.mcp.json') return
  const strayAbs = resolve(root, 'mcp.json')
  const inNewFiles = files.some((f) => f.path === 'mcp.json')
  const inPriorManifest = hasPrior && Object.prototype.hasOwnProperty.call(ownedFiles, 'mcp.json')
  if (!inNewFiles && !inPriorManifest && existsSync(strayAbs) && statSync(strayAbs).isFile()) {
    warnings.push(
      'found mcp.json at the plugin root; the source MCP default is .mcp.json — rename it if it is your MCP config',
    )
  }
}

function checkUnownedConflicts(
  root: string,
  files: FileSet,
  ownedFiles: Record<string, ManifestEntry>,
  force = false,
): void {
  const conflicts: string[] = []
  for (const file of files) {
    if (force) continue
    const abs = resolve(root, file.path)
    if (!existsSync(abs)) continue
    if (Object.prototype.hasOwnProperty.call(ownedFiles, file.path)) continue
    if (readFileSync(abs, 'utf8') === file.content) continue
    conflicts.push(file.path)
  }
  if (conflicts.length > 0) {
    const packageJsonNote = conflicts.includes('package.json')
      ? ' — note: package.json merging is not yet supported; either exclude the opencode and pi adapters (harnesses.exclude) or move your package.json fields into the generated one manually. --force will REPLACE your package.json entirely.'
      : ''
    throw new ConfigError(
      `refusing to overwrite existing file(s) not created by everyharness: ${conflicts.join(', ')} (re-run with --force to overwrite)${packageJsonNote}`,
    )
  }
}

function manifestFilesEqual(actual: Record<string, ManifestEntry>, expected: Record<string, ManifestEntry>): boolean {
  const keys = Object.keys(expected)
  if (Object.keys(actual).length !== keys.length) return false
  return keys.every((path) => {
    const a = actual[path] as unknown
    const e = expected[path]
    if (typeof a !== 'object' || a === null || Array.isArray(a)) return false
    const rec = a as Record<string, unknown>
    return rec.sha256 === e.sha256 && rec.executable === e.executable && Object.keys(rec).length === Object.keys(e).length
  })
}

export function generate(
  root: string,
  adapterList: HarnessAdapter[] = adapters,
  opts: { force?: boolean } = {},
): GenerateResult {
  const { model, active, files, warnings } = computeGeneration(root, adapterList)

  let prior: GenerationManifest | undefined
  try {
    prior = loadManifest(root)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    warnings.push(`ignoring unreadable generation manifest (${e.message}); skipping prune for this run`)
    prior = undefined
  }
  const rootAbs = resolve(root)
  const ownedFiles = prior?.files ?? {}

  warnStrayMcpJson(root, model.config, files, ownedFiles, prior !== undefined, warnings)
  checkUnownedConflicts(root, files, ownedFiles, Boolean(opts.force))

  const pruned: string[] = []
  if (prior) {
    const newPaths = new Set(files.map((f) => f.path))
    for (const [path, entry] of Object.entries(prior.files)) {
      if (newPaths.has(path)) continue

      const abs = resolveSafe(rootAbs, path)
      if (!abs) {
        warnings.push(`ignoring manifest entry with unsafe path ${path}`)
        continue
      }

      if (!existsSync(abs)) continue
      if (sha256(readFileSync(abs, 'utf8')) === entry.sha256) {
        rmSync(abs)
        pruned.push(path)
        let parent = dirname(abs)
        while (resolve(parent) !== rootAbs && existsSync(parent) && readdirSync(parent).length === 0) {
          rmdirSync(parent)
          parent = dirname(parent)
        }
      } else {
        warnings.push(`stale generated file ${path} was hand-modified; delete it or move changes into everyharness.yaml`)
      }
    }
  }

  writeFileSet(root, files)
  saveManifest(root, files, TOOL_VERSION)

  const readme = injectReadme(root, model, active)
  if (readme.warning) warnings.push(readme.warning)

  return { files, warnings, adaptersRun: active.map((a) => a.name), pruned, readmeInjected: readme.injected }
}

export function checkGenerate(
  root: string,
  adapterList: HarnessAdapter[] = adapters,
  opts: { checkExecBit?: boolean } = {},
): CheckGenerateResult {
  const checkExecBit = opts.checkExecBit ?? process.platform !== 'win32'
  const { model, active, files, warnings } = computeGeneration(root, adapterList)
  const rootAbs = resolve(root)

  const prior = loadManifest(root)
  if (prior) {
    for (const path of Object.keys(prior.files)) {
      if (!resolveSafe(rootAbs, path)) throw new ConfigError(`${MANIFEST_PATH} contains unsafe path: ${path}`)
    }
  }

  const ownedFiles = prior?.files ?? {}
  warnStrayMcpJson(root, model.config, files, ownedFiles, prior !== undefined, warnings)
  checkUnownedConflicts(root, files, ownedFiles)

  const expected = buildManifest(files, TOOL_VERSION)
  const missingManifest = prior === undefined
  const manifestMismatch = prior !== undefined && (prior.schema !== expected.schema || !manifestFilesEqual(prior.files, expected.files))

  const added: string[] = []
  const modified: string[] = []
  for (const file of files) {
    const abs = resolveSafe(rootAbs, file.path)
    if (!abs) throw new ConfigError(`generated file path escapes plugin root: ${file.path}`)
    if (!existsSync(abs)) { added.push(file.path); continue }
    const exp = expected.files[file.path]
    const diskExec = (statSync(abs).mode & 0o111) !== 0
    if (sha256(readFileSync(abs, 'utf8')) !== exp.sha256 || (checkExecBit && diskExec !== Boolean(exp.executable))) {
      modified.push(file.path)
    }
  }

  const pruned: string[] = []
  if (prior) {
    const newPaths = new Set(files.map((f) => f.path))
    for (const [path, entry] of Object.entries(prior.files)) {
      if (newPaths.has(path)) continue
      const abs = resolveSafe(rootAbs, path)!
      if (!existsSync(abs)) continue
      if (sha256(readFileSync(abs, 'utf8')) === entry.sha256) pruned.push(path)
      else warnings.push(`stale generated file ${path} was hand-modified; delete it or move changes into everyharness.yaml`)
    }
  }

  added.sort(); modified.sort(); pruned.sort()
  const readme = injectReadme(root, model, active, { dryRun: true })
  if (readme.warning) warnings.push(readme.warning)
  const readmeOutdated = readme.injected
  const fresh = !missingManifest && !manifestMismatch && !added.length && !modified.length && !pruned.length && !readmeOutdated

  return { fresh, missingManifest, added, modified, pruned, manifestMismatch, readmeOutdated, warnings }
}
