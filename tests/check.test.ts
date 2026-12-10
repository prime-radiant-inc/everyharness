import { describe, it, expect } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generate } from '../src/generate.js'
import { runCheck } from '../src/check.js'
import { ConfigError } from '../src/config.js'
import { MANIFEST_PATH } from '../src/manifest.js'

function freshFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eh-check-'))
  cpSync('fixtures/kitchen-sink', dir, { recursive: true })
  return dir
}

function generatedFixture(): string {
  const dir = freshFixture()
  generate(dir)
  return dir
}

describe('runCheck', () => {
  it('returns exitCode 0 and ok: true on a clean generated plugin', () => {
    const dir = generatedFixture()
    const res = runCheck(dir)
    expect(res.ok).toBe(true)
    expect(res.exitCode).toBe(0)
    expect(res.validate.ok).toBe(true)
    expect(res.bump.drift).toBe(false)
    expect(res.generate.fresh).toBe(true)
  })

  it('returns exitCode 2 when only schema errors exist', () => {
    const dir = freshFixture()
    const yamlPath = join(dir, 'everyharness.yaml')
    // Remove required "name" from .claude-plugin/plugin.json via harness manifest override
    // so generate() itself produces a fresh, drift-free tree that fails schema validation.
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace(
        '    manifest:\n',
        '    manifest:\n      name: null\n',
      ),
    )
    generate(dir)
    const res = runCheck(dir)
    expect(res.ok).toBe(false)
    expect(res.exitCode).toBe(2)
    expect(res.validate.drift.clean).toBe(true)
    expect(res.validate.schemaErrors.length).toBeGreaterThan(0)
    expect(res.bump.drift).toBe(false)
    expect(res.generate.fresh).toBe(true)
  })

  it('gives exitCode 3 precedence over 2 when both schema error and drift or stale generation exist', () => {
    // Case A: schema error + manifest drift (un-refreshed tampered plugin.json)
    const dirA = generatedFixture()
    writeFileSync(join(dirA, '.claude-plugin/plugin.json'), JSON.stringify({ version: '0.1.0' }) + '\n')
    const resA = runCheck(dirA)
    expect(resA.ok).toBe(false)
    expect(resA.exitCode).toBe(3)
    expect(resA.validate.schemaErrors.length).toBeGreaterThan(0)
    expect(resA.validate.drift.clean).toBe(false)

    // Case B: schema error (manifest hash refreshed so validate alone returns 2) + stale README / config
    const dirB = generatedFixture()
    const broken = JSON.stringify({ version: '0.1.0' }) + '\n'
    writeFileSync(join(dirB, '.claude-plugin/plugin.json'), broken)
    const mp = join(dirB, MANIFEST_PATH)
    const recorded = JSON.parse(readFileSync(mp, 'utf8'))
    recorded.files['.claude-plugin/plugin.json'] = {
      sha256: createHash('sha256').update(broken).digest('hex'),
    }
    writeFileSync(mp, JSON.stringify(recorded))
    // Also introduce a stale release.json version mismatch
    writeFileSync(join(dirB, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    const resB = runCheck(dirB)
    expect(resB.ok).toBe(false)
    expect(resB.exitCode).toBe(3)
    expect(resB.validate.drift.clean).toBe(true)
    expect(resB.validate.schemaErrors.length).toBeGreaterThan(0)
    expect(resB.bump.drift).toBe(true)
  })

  it('returns exitCode 3 on un-regenerated config edit or release.json version mismatch', () => {
    const dirConfig = generatedFixture()
    const yamlPath = join(dirConfig, 'everyharness.yaml')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'),
    )
    const resConfig = runCheck(dirConfig)
    expect(resConfig.ok).toBe(false)
    expect(resConfig.exitCode).toBe(3)
    expect(resConfig.validate.ok).toBe(true)
    expect(resConfig.generate.fresh).toBe(false)

    const dirBump = generatedFixture()
    writeFileSync(join(dirBump, 'release.json'), JSON.stringify({ version: '0.2.0' }) + '\n')
    const resBump = runCheck(dirBump)
    expect(resBump.ok).toBe(false)
    expect(resBump.exitCode).toBe(3)
    expect(resBump.bump.drift).toBe(true)
  })

  it('throws ConfigError on missing manifest or unowned conflicting file', () => {
    const dirNoManifest = freshFixture()
    expect(() => runCheck(dirNoManifest)).toThrow(ConfigError)

    const dirConflict = generatedFixture()
    const yamlPath = join(dirConflict, 'everyharness.yaml')
    // Generate without gemini first, drop a hand-written GEMINI.md, then re-enable gemini
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'),
    )
    generate(dirConflict)
    writeFileSync(join(dirConflict, 'GEMINI.md'), 'hand-written\n')
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('harnesses:\n  exclude: [gemini]\n', 'harnesses:\n'),
    )
    expect(() => runCheck(dirConflict)).toThrow(ConfigError)
  })

  it('throws ConfigError when manifest JSON is corrupt even if files exist', () => {
    const dir = generatedFixture()
    writeFileSync(join(dir, MANIFEST_PATH), 'not-json')
    expect(() => runCheck(dir)).toThrow(ConfigError)

    const dirMissing = generatedFixture()
    rmSync(join(dirMissing, MANIFEST_PATH))
    expect(() => runCheck(dirMissing)).toThrow(ConfigError)
  })
})
