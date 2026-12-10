import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { ConfigError } from './config.js'
import { assertContainedPath, type FileSet } from './fileset.js'

export const MANIFEST_PATH = '.everyharness/manifest.json'

const ALLOWED_OUTPUT_PREFIXES = [
  '.claude-plugin/',
  '.cursor-plugin/',
  '.codex-plugin/',
  '.devin-plugin/',
  '.kimi-plugin/',
  '.hermes-plugin/',
  '.muse-plugin/',
  '.agents/plugins/',
  '.opencode/',
  '.pi/',
  'hooks/everyharness/',
  'docs/install/',
] as const

const ALLOWED_OUTPUT_FILES = new Set([
  'docs/support-matrix.md',
  'package.json',
  'plugin.json',
  'mcp.json',
  'gemini-extension.json',
  'GEMINI.md',
])

export interface ManifestEntry {
  sha256: string
  executable?: true
}

export interface GenerationManifest {
  schema: 1
  tool: string
  files: Record<string, ManifestEntry>
}

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function isExecutable(path: string): boolean {
  return (statSync(path).mode & 0o111) !== 0
}

/**
 * Returns true when `relPath` falls within the built-in adapters' or docs
 * stage's output namespace, rejecting relative traversal, leading slashes, and
 * Windows backslashes.
 */
export function isAllowedOutputPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || /[\x00-\x1f\x7f]/.test(relPath)) {
    return false
  }
  const segments = relPath.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return false
  }
  if (ALLOWED_OUTPUT_FILES.has(relPath)) return true
  if (ALLOWED_OUTPUT_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return true
  return /^commands\/[^/]+\.toml$/.test(relPath)
}

export function buildManifest(files: FileSet, toolVersion: string): GenerationManifest {
  return {
    schema: 1,
    tool: `everyharness@${toolVersion}`,
    files: Object.fromEntries(
      [...files]
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((f) => [f.path, { sha256: sha256(f.content), ...(f.executable ? { executable: true as const } : {}) }]),
    ),
  }
}

export function loadManifest(root: string): GenerationManifest | undefined {
  const abs = assertContainedPath(root, MANIFEST_PATH)
  if (!existsSync(abs)) return undefined
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (e) {
    throw new ConfigError(`${MANIFEST_PATH} is not valid JSON: ${(e as Error).message}`, [], { cause: e })
  }
  const m = manifest as GenerationManifest
  if (typeof m !== 'object' || m === null || typeof m.files !== 'object' || m.files === null || Array.isArray(m.files)) {
    throw new ConfigError(`${MANIFEST_PATH} has an unrecognized format — regenerate with \`everyharness generate\``)
  }
  return m
}

export function saveManifest(root: string, files: FileSet, toolVersion: string): void {
  const manifest = buildManifest(files, toolVersion)
  const abs = assertContainedPath(root, MANIFEST_PATH)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, JSON.stringify(manifest, null, 2) + '\n')
}

export interface DriftReport {
  missing: string[]
  modified: string[]
  clean: boolean
}

export function checkDrift(root: string, opts: { checkExecBit?: boolean } = {}): DriftReport {
  const checkExecBit = opts.checkExecBit ?? process.platform !== 'win32'
  const manifest = loadManifest(root)
  if (!manifest) {
    throw new ConfigError(`no generation manifest at ${MANIFEST_PATH} — run \`everyharness generate\` first`)
  }
  const missing: string[] = []
  const modified: string[] = []
  for (const [path, entry] of Object.entries(manifest.files)) {
    const filePath = assertContainedPath(root, path)
    if (!existsSync(filePath)) missing.push(path)
    else if (
      sha256(readFileSync(filePath, 'utf8')) !== entry.sha256 ||
      (checkExecBit && isExecutable(filePath) !== Boolean(entry.executable))
    )
      modified.push(path)
  }
  return { missing, modified, clean: missing.length === 0 && modified.length === 0 }
}
