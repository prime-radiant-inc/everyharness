import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveCliSpec } from '../action/resolve-cli.mjs'

function makeActionDir(version: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'eh-action-pkg-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'everyharness', version }))
  return dir
}

function makePluginDir(manifestContent?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'eh-action-plugin-'))
  if (manifestContent !== undefined) {
    mkdirSync(join(dir, '.everyharness'), { recursive: true })
    writeFileSync(join(dir, '.everyharness', 'manifest.json'), manifestContent)
  }
  return dir
}

describe('action/resolve-cli', () => {
  it('uses an explicit version input and avoids double-prefixing everyharness@', () => {
    const actionPath = makeActionDir('1.1.0')
    const targetDir = makePluginDir()

    expect(resolveCliSpec({ versionInput: '1.2.3', targetDir, actionPath })).toEqual({
      ok: true,
      pkg: 'everyharness@1.2.3',
    })
    expect(resolveCliSpec({ versionInput: 'everyharness@1.2.3', targetDir, actionPath })).toEqual({
      ok: true,
      pkg: 'everyharness@1.2.3',
    })
  })

  it('resolves file: paths relative to cwd and rejects bare file:', () => {
    const actionPath = makeActionDir('1.0.0')
    const targetDir = makePluginDir()
    const workspace = mkdtempSync(join(tmpdir(), 'eh-action-ws-'))

    expect(resolveCliSpec({ versionInput: 'file:dist/pkg.tgz', targetDir, actionPath, cwd: workspace })).toEqual({
      ok: true,
      pkg: `file:${resolve(workspace, 'dist/pkg.tgz')}`,
    })
    expect(resolveCliSpec({ versionInput: 'file:', targetDir, actionPath, cwd: workspace }).ok).toBe(false)
  })

  it('uses the manifest tool version when >= 1.1.0 (including prereleases)', () => {
    const actionPath = makeActionDir('1.5.0')

    const stableDir = makePluginDir(JSON.stringify({ schema: 1, tool: 'everyharness@1.1.0', files: {} }))
    expect(resolveCliSpec({ versionInput: '', targetDir: stableDir, actionPath })).toEqual({
      ok: true,
      pkg: 'everyharness@1.1.0',
    })

    const preDir = makePluginDir(JSON.stringify({ schema: 1, tool: 'everyharness@1.2.0-rc.1', files: {} }))
    expect(resolveCliSpec({ versionInput: '', targetDir: preDir, actionPath })).toEqual({
      ok: true,
      pkg: 'everyharness@1.2.0-rc.1',
    })
  })

  it('rejects manifest tool versions below 1.1.0 with an upgrade hint', () => {
    const actionPath = makeActionDir('1.1.0')
    for (const oldTool of ['everyharness@1.0.0', 'everyharness@1.0.1', 'everyharness@1.0.0-rc.1', 'everyharness@0.9.0']) {
      const targetDir = makePluginDir(JSON.stringify({ schema: 1, tool: oldTool, files: {} }))
      const result = resolveCliSpec({ versionInput: '', targetDir, actionPath })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('predates `everyharness check` (>= 1.1.0)')
    }
  })

  it('falls back to the Action version when the manifest is missing, corrupt, or has an unrecognized tool', () => {
    const actionPath = makeActionDir('1.1.0')

    for (const targetDir of [
      makePluginDir(),
      makePluginDir('not-json'),
      makePluginDir(JSON.stringify({ schema: 1, tool: 'everyharness@1.2.0 --evil', files: {} })),
      makePluginDir(JSON.stringify({ schema: 1, tool: 'other-tool@2.0.0', files: {} })),
    ]) {
      expect(resolveCliSpec({ versionInput: '', targetDir, actionPath })).toEqual({
        ok: true,
        pkg: 'everyharness@1.1.0',
      })
    }
  })

  it('enforces the >= 1.1.0 floor on the fallback path too', () => {
    const actionPath = makeActionDir('1.0.0')
    const targetDir = makePluginDir()

    const result = resolveCliSpec({ versionInput: '', targetDir, actionPath })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('requires CLI >= 1.1.0')
  })
})
