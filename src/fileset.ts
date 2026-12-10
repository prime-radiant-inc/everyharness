import { mkdirSync, writeFileSync, chmodSync, existsSync, lstatSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { ConfigError } from './config.js'

export interface GeneratedFile {
  path: string
  content: string
  executable?: boolean
}
export type FileSet = GeneratedFile[]

function tryLstat(path: string, label: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    if (code === 'ELOOP') {
      throw new ConfigError(`path traverses a symlink loop: ${label}`, [], { cause: e })
    }
    throw e
  }
}

function realpathOrNearestAncestor(absPath: string, label: string): string {
  const missing: string[] = []
  let cur = absPath
  while (!existsSync(cur)) {
    const stat = tryLstat(cur, label)
    if (stat?.isSymbolicLink()) {
      throw new ConfigError(`path traverses a dangling symlink: ${label}`)
    }
    const parent = dirname(cur)
    if (parent === cur) break
    missing.unshift(basename(cur))
    cur = parent
  }
  let realCur: string
  try {
    realCur = realpathSync(cur)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ELOOP') {
      throw new ConfigError(`path traverses a symlink loop: ${label}`, [], { cause: e })
    }
    throw e
  }
  return missing.length ? join(realCur, ...missing) : realCur
}

/**
 * Verifies that `relPath` stays strictly inside `root` both lexically and after
 * resolving symlinks on existing ancestors, and that an existing target is not a
 * symlink. Returns the resolved absolute target path.
 */
export function assertContainedPath(root: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath)) {
    throw new ConfigError(`generated file path must be a non-empty relative path inside plugin root: ${relPath}`)
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    throw new ConfigError(`generated file path contains invalid control characters: ${JSON.stringify(relPath)}`)
  }
  const rootAbs = resolve(root)
  const rootPrefix = rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep
  const abs = resolve(rootAbs, relPath)
  if (!abs.startsWith(rootPrefix)) {
    throw new ConfigError(`generated file path escapes plugin root: ${relPath}`)
  }
  const absStat = tryLstat(abs, relPath)
  if (absStat?.isSymbolicLink()) {
    throw new ConfigError(`generated file path must not be a symlink: ${relPath}`)
  }
  const realRoot = realpathOrNearestAncestor(rootAbs, root)
  const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
  const realAbs = realpathOrNearestAncestor(abs, relPath)
  if (!realAbs.startsWith(realRootPrefix)) {
    throw new ConfigError(`generated file path resolves outside plugin root via symlink: ${relPath}`)
  }
  return abs
}

export function writeFileSet(root: string, files: FileSet): void {
  const resolved = files.map((file) => ({
    file,
    abs: assertContainedPath(root, file.path),
  }))
  for (const { file, abs } of resolved) {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, file.content)
    chmodSync(abs, file.executable ? 0o755 : 0o644)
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
