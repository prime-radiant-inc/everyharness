import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEMVER_RE = /^(\d+)\.(\d+)\.\d+(?:-[0-9A-Za-z.-]+)?$/
const MANIFEST_TOOL_RE = /^everyharness@(\d+)\.(\d+)\.\d+(?:-[0-9A-Za-z.-]+)?$/

function meetsCheckFloor(major, minor) {
  return major > 1 || (major === 1 && minor >= 1)
}

export function resolveCliSpec({ versionInput = '', targetDir, actionPath, cwd = process.cwd() }) {
  const input = String(versionInput).trim()
  if (input) {
    if (input.startsWith('file:')) {
      const target = input.slice(5)
      if (!target) {
        return { ok: false, error: 'Invalid version input "file:": expected a tarball path.' }
      }
      return { ok: true, pkg: `file:${resolve(cwd, target)}` }
    }
    const pkg = input.startsWith('everyharness@') ? input : `everyharness@${input}`
    return { ok: true, pkg }
  }

  const manifestPath = join(targetDir, '.everyharness', 'manifest.json')
  if (existsSync(manifestPath)) {
    let tool
    try {
      tool = JSON.parse(readFileSync(manifestPath, 'utf8'))?.tool
    } catch {
      // Fall through so `everyharness check` reports corrupt manifest JSON with full context.
    }
    const match = typeof tool === 'string' ? MANIFEST_TOOL_RE.exec(tool) : null
    if (match) {
      if (!meetsCheckFloor(Number(match[1]), Number(match[2]))) {
        return {
          ok: false,
          error: `.everyharness/manifest.json was generated with ${tool}, which predates \`everyharness check\` (>= 1.1.0). Regenerate with \`npx everyharness@latest generate\` and commit the result.`,
        }
      }
      return { ok: true, pkg: tool }
    }
  }

  const actionPkg = JSON.parse(readFileSync(join(actionPath, 'package.json'), 'utf8'))
  const actionVer = String(actionPkg?.version ?? '')
  const fallbackMatch = SEMVER_RE.exec(actionVer)
  if (!fallbackMatch || !meetsCheckFloor(Number(fallbackMatch[1]), Number(fallbackMatch[2]))) {
    return {
      ok: false,
      error: `everyharness GitHub Action requires CLI >= 1.1.0, but this Action ref is everyharness@${actionVer || 'unknown'}. Pass an explicit \`version\` input or use a >= 1.1.0 release.`,
    }
  }
  return { ok: true, pkg: `everyharness@${actionVer}` }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const targetDir = resolve(process.argv[2] || process.env.INPUT_WORKING_DIRECTORY || '.')
  const actionPath = process.env.GITHUB_ACTION_PATH || resolve(fileURLToPath(new URL('..', import.meta.url)))
  const result = resolveCliSpec({
    versionInput: process.env.INPUT_VERSION ?? '',
    targetDir,
    actionPath,
    cwd: process.cwd(),
  })
  if (!result.ok) {
    process.stderr.write(`::error::${result.error}\n`)
    process.exit(1)
  }
  process.stdout.write(`${result.pkg}\n`)
}
