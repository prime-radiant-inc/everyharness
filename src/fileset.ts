import { mkdirSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { ConfigError } from './config.js'

export interface GeneratedFile {
  path: string
  content: string
  executable?: boolean
}
export type FileSet = GeneratedFile[]

export function resolveSafePath(rootAbs: string, relPath: string): string | undefined {
  if (isAbsolute(relPath)) return undefined
  const abs = resolve(rootAbs, relPath)
  return abs.startsWith(rootAbs + sep) ? abs : undefined
}

export function writeFileSet(root: string, files: FileSet): void {
  const rootAbs = resolve(root)
  const resolved = files.map((file) => {
    const abs = resolveSafePath(rootAbs, file.path)
    if (!abs) {
      const reason = isAbsolute(file.path) ? 'must be relative to plugin root' : 'escapes plugin root'
      throw new ConfigError(`generated file path ${reason}: ${file.path}`)
    }
    return { file, abs }
  })
  for (const { file, abs } of resolved) {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, file.content)
    if (file.executable) {
      chmodSync(abs, 0o755)
    } else {
      const mode = statSync(abs).mode
      if ((mode & 0o111) !== 0) {
        chmodSync(abs, mode & ~0o111)
      }
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Deep-merges two objects. For each key in override:
 * - If the value is `null`, the key is deleted from the result (delete sentinel).
 * - If both base and override values are plain objects, recurse.
 * - Otherwise, replace the base value with the override value.
 *
 * Null-stripping applies at every depth, even where base has no corresponding
 * key: a missing key recurses against an empty object rather than adopting the
 * override subtree verbatim, so a `null` nested arbitrarily deep is always
 * treated as a delete sentinel. Arrays are opaque to the sentinel — they
 * replace the base value wholesale, so `null` entries inside an array survive.
 *
 * Note: A literal null can no longer be set via overrides as a value; `null` is
 * treated as a delete sentinel. This is a deliberate trade-off to enable removal
 * of inherited fields.
 */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(override)) return override

  const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {}

  for (const [key, value] of Object.entries(override)) {
    if (value === null) {
      delete out[key]
    } else {
      out[key] = deepMerge(out[key], value)
    }
  }
  return out
}
