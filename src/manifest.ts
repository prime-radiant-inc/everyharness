import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ConfigError } from './config.js'
import { resolveSafePath, type FileSet } from './fileset.js'

export const MANIFEST_PATH = '.everyharness/manifest.json'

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

export function loadManifest(root: string): GenerationManifest | undefined {
  const abs = join(root, MANIFEST_PATH)
  if (!existsSync(abs)) return undefined
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (e) {
    throw new ConfigError(`${MANIFEST_PATH} is not valid JSON: ${(e as Error).message}`, [], { cause: e })
  }
  const m = manifest as GenerationManifest
  if (
    typeof m !== 'object' ||
    m === null ||
    typeof m.files !== 'object' ||
    m.files === null ||
    Array.isArray(m.files)
  ) {
    throw new ConfigError(`${MANIFEST_PATH} has an unrecognized format — regenerate with \`everyharness generate\``)
  }
  for (const [path, entry] of Object.entries(m.files)) {
    if (typeof entry !== 'object' || entry === null || typeof (entry as ManifestEntry).sha256 !== 'string') {
      throw new ConfigError(
        `${MANIFEST_PATH} has an invalid entry for ${path} — regenerate with \`everyharness generate\``,
      )
    }
  }
  return m
}

export function buildManifest(files: FileSet, toolVersion: string): GenerationManifest {
  return {
    schema: 1,
    tool: `everyharness@${toolVersion}`,
    files: Object.fromEntries(
      [...files]
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map((f) => [f.path, { sha256: sha256(f.content), ...(f.executable ? { executable: true as const } : {}) }]),
    ),
  }
}

export function saveManifest(root: string, files: FileSet, toolVersion: string): void {
  const manifest = buildManifest(files, toolVersion)
  const abs = join(root, MANIFEST_PATH)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, JSON.stringify(manifest, null, 2) + '\n')
}

export interface DriftReport {
  missing: string[]
  modified: string[]
  clean: boolean
}

export function compareManifestEntries(
  root: string,
  entries: Record<string, ManifestEntry>,
  opts: { checkExecBit?: boolean } = {},
): DriftReport {
  const checkExecBit = opts.checkExecBit ?? process.platform !== 'win32'
  const rootAbs = resolve(root)
  const missing: string[] = []
  const modified: string[] = []
  for (const [path, entry] of Object.entries(entries)) {
    const filePath = resolveSafePath(rootAbs, path)
    if (!filePath) {
      throw new ConfigError(`${MANIFEST_PATH} contains unsafe path: ${path} — regenerate with \`everyharness generate\``)
    }
    if (!existsSync(filePath)) {
      missing.push(path)
    } else if (
      sha256(readFileSync(filePath, 'utf8')) !== entry.sha256 ||
      (checkExecBit && isExecutable(filePath) !== Boolean(entry.executable))
    ) {
      modified.push(path)
    }
  }
  return { missing, modified, clean: missing.length === 0 && modified.length === 0 }
}

export function checkDrift(root: string, opts: { checkExecBit?: boolean } = {}): DriftReport {
  const manifest = loadManifest(root)
  if (!manifest) {
    throw new ConfigError(`no generation manifest at ${MANIFEST_PATH} — run \`everyharness generate\` first`)
  }
  return compareManifestEntries(root, manifest.files, opts)
}
