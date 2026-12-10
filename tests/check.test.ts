import { describe, it, expect } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generate } from '../src/generate.js'
import { runCheck } from '../src/check.js'
import { ConfigError } from '../src/config.js'
import { MANIFEST_PATH } from '../src/manifest.js'

function freshFixture(preGenerate = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'eh-check-'))
  cpSync('fixtures/kitchen-sink', dir, { recursive: true })
  if (preGenerate) generate(dir)
  return dir
}

describe('runCheck', () => {
  it('returns exitCode 0 on clean plugin and exitCode 2 when only schema errors exist', () => {
    const clean = runCheck(freshFixture())
    expect(clean.ok).toBe(true)
    expect(clean.exitCode).toBe(0)

    const dirSchema = freshFixture(false)
    const yaml = join(dirSchema, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
    generate(dirSchema)
    const res = runCheck(dirSchema)
    expect(res.ok).toBe(false)
    expect(res.exitCode).toBe(2)
    expect(res.validate.schemaErrors.length).toBeGreaterThan(0)
  })

  it('gives exitCode 3 precedence over 2 for drift/bump/config staleness', () => {
    const dirDrift = freshFixture()
    writeFileSync(join(dirDrift, '.claude-plugin/plugin.json'), JSON.stringify({ version: '0.1.0' }) + '\n')
    expect(runCheck(dirDrift).exitCode).toBe(3)

    const dirBump = freshFixture()
    const broken = JSON.stringify({ version: '0.1.0' }) + '\n'
    writeFileSync(join(dirBump, '.claude-plugin/plugin.json'), broken)
    const m = JSON.parse(readFileSync(join(dirBump, MANIFEST_PATH), 'utf8'))
    m.files['.claude-plugin/plugin.json'] = { sha256: createHash('sha256').update(broken).digest('hex') }
    writeFileSync(join(dirBump, MANIFEST_PATH), JSON.stringify(m))
    writeFileSync(join(dirBump, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    expect(runCheck(dirBump).exitCode).toBe(3)

    const dirConfig = freshFixture()
    const yaml = join(dirConfig, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    const resConfig = runCheck(dirConfig)
    expect(resConfig.exitCode).toBe(3)
    expect(resConfig.generate.fresh).toBe(false)
  })

  it('throws ConfigError on missing/corrupt manifest or unowned conflict', () => {
    expect(() => runCheck(freshFixture(false))).toThrow(ConfigError)

    const dirCorrupt = freshFixture()
    writeFileSync(join(dirCorrupt, MANIFEST_PATH), 'not-json')
    expect(() => runCheck(dirCorrupt)).toThrow(ConfigError)

    const dirMissing = freshFixture()
    rmSync(join(dirMissing, MANIFEST_PATH))
    expect(() => runCheck(dirMissing)).toThrow(ConfigError)

    const dirConflict = freshFixture(false)
    const yaml = join(dirConflict, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    generate(dirConflict)
    writeFileSync(join(dirConflict, 'GEMINI.md'), 'hand-written\n')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n  exclude: [gemini]\n', 'harnesses:\n'))
    expect(() => runCheck(dirConflict)).toThrow(ConfigError)
  })
})
