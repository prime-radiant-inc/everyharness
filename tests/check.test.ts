import { describe, it, expect } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generate, TOOL_VERSION } from '../src/generate.js'
import { runCheck, formatCheckReport, resolveAnnotationFile } from '../src/check.js'
import { ConfigError } from '../src/config.js'
import { MANIFEST_PATH } from '../src/manifest.js'

function freshFixture(preGenerate = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'eh-check-'))
  cpSync('fixtures/kitchen-sink', dir, { recursive: true })
  if (preGenerate) generate(dir)
  return dir
}

function schemaErrorFixture(): string {
  const dir = freshFixture(false)
  const yaml = join(dir, 'everyharness.yaml')
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
  generate(dir)
  return dir
}

describe('runCheck', () => {
  it('returns exitCode 0 on a clean plugin', () => {
    const res = runCheck(freshFixture())
    expect(res.exitCode).toBe(0)
    expect(res.validate.drift.clean).toBe(true)
    expect(res.bump.drift).toBe(false)
    expect(res.generate.fresh).toBe(true)
  })

  it('returns exitCode 2 when only schema errors exist', () => {
    const res = runCheck(schemaErrorFixture())
    expect(res.exitCode).toBe(2)
    expect(res.validate.drift.clean).toBe(true)
    expect(res.generate.fresh).toBe(true)
    expect(res.validate.schemaErrors.length).toBeGreaterThan(0)
  })

  it('gives exitCode 3 precedence over 2 when a generated file drifted', () => {
    const dir = schemaErrorFixture()
    expect(runCheck(dir).exitCode).toBe(2)

    writeFileSync(join(dir, 'GEMINI.md'), 'hand-edited\n')
    const res = runCheck(dir)
    expect(res.validate.schemaErrors.length).toBeGreaterThan(0)
    expect(res.validate.drift.modified).toEqual(['GEMINI.md'])
    expect(res.exitCode).toBe(3)
  })

  it('gives exitCode 3 precedence over 2 when only release.json version mismatches', () => {
    const dir = schemaErrorFixture()
    expect(runCheck(dir).exitCode).toBe(2)

    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    const res = runCheck(dir)
    expect(res.validate.drift.clean).toBe(true)
    expect(res.generate.fresh).toBe(true)
    expect(res.validate.schemaErrors.length).toBeGreaterThan(0)
    expect(res.bump.drift).toBe(true)
    expect(res.exitCode).toBe(3)
  })

  it('returns exitCode 3 when config changes make generated files stale', () => {
    const dir = freshFixture()
    const yaml = join(dir, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))

    const res = runCheck(dir)
    expect(res.exitCode).toBe(3)
    expect(res.generate.fresh).toBe(false)
  })

  it('returns exitCode 3 when the plugin has never been generated', () => {
    const res = runCheck(freshFixture(false))
    expect(res.exitCode).toBe(3)
    expect(res.generate.missingManifest).toBe(true)
  })

  it('throws ConfigError on corrupt manifest JSON', () => {
    const dir = freshFixture()
    writeFileSync(join(dir, MANIFEST_PATH), 'not-json')

    expect(() => runCheck(dir)).toThrow(ConfigError)
  })

  it('returns exitCode 3 when the generation manifest is deleted', () => {
    const dir = freshFixture()
    rmSync(join(dir, MANIFEST_PATH))

    const res = runCheck(dir)
    expect(res.exitCode).toBe(3)
    expect(res.generate.missingManifest).toBe(true)
  })

  it('throws ConfigError on an unowned file conflict', () => {
    const dir = freshFixture(false)
    const yaml = join(dir, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    generate(dir)
    writeFileSync(join(dir, 'GEMINI.md'), 'hand-written\n')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n  exclude: [gemini]\n', 'harnesses:\n'))

    expect(() => runCheck(dir)).toThrow(ConfigError)
  })
})

describe('check GitHub formatting', () => {
  it('resolves annotation file paths relative to workspace when inside it and absolute when outside', () => {
    const repo = mkdtempSync(join(tmpdir(), 'eh-check-ws-'))
    const pluginDir = join(repo, 'packages', 'my-plugin')
    mkdirSync(pluginDir, { recursive: true })
    const other = mkdtempSync(join(tmpdir(), 'eh-check-other-'))

    expect(resolveAnnotationFile(pluginDir, 'GEMINI.md', repo)).toBe('packages/my-plugin/GEMINI.md')
    expect(resolveAnnotationFile(pluginDir, 'GEMINI.md', other)).toBe(join(realpathSync(pluginDir), 'GEMINI.md'))
  })

  it('orders version, stale, and schema annotations ahead of per-file drift', () => {
    const dir = schemaErrorFixture()
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')
    const yaml = join(dir, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    writeFileSync(join(dir, 'GEMINI.md'), 'hand-edited\n')

    const report = formatCheckReport(runCheck(dir), { dir, format: 'github', workspace: dir })
    const titles = report.stdout.map((line) => /title=([^:]+)::/.exec(line)?.[1])
    expect(titles.indexOf('Version mismatch')).toBeGreaterThanOrEqual(0)
    expect(titles.indexOf('Stale generated files')).toBeGreaterThan(titles.indexOf('Version mismatch'))
    expect(titles.indexOf('Schema validation error')).toBeGreaterThan(titles.indexOf('Stale generated files'))
    expect(titles.indexOf('Generated file drifted')).toBeGreaterThan(titles.indexOf('Schema validation error'))
  })

  it('includes CLI version-skew details in the stale GitHub annotation without suggesting a downgrade', () => {
    const dir = freshFixture()
    const manifestPath = join(dir, MANIFEST_PATH)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.tool = 'everyharness@0.9.0'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const yaml = join(dir, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))

    const olderReport = formatCheckReport(runCheck(dir), { dir, format: 'github', workspace: dir })
    expect(olderReport.stdout).toHaveLength(1)
    expect(olderReport.stdout[0]).toContain(
      `manifest built with everyharness@0.9.0, current CLI is everyharness@${TOOL_VERSION}`,
    )
    expect(olderReport.stdout[0]).toContain(`npx everyharness@${TOOL_VERSION} generate`)

    manifest.tool = 'everyharness@99.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const newerReport = formatCheckReport(runCheck(dir), { dir, format: 'github', workspace: dir })
    expect(newerReport.stdout).toHaveLength(1)
    expect(newerReport.stdout[0]).toContain(
      `manifest built with everyharness@99.0.0, current CLI is everyharness@${TOOL_VERSION}`,
    )
    expect(newerReport.stdout[0]).not.toContain(`npx everyharness@${TOOL_VERSION} generate`)
  })

  it('suppresses static capability notices while preserving actionable and config-dependent adapter warnings', () => {
    const dir = freshFixture()
    writeFileSync(join(dir, 'README.md'), '# No install markers\n')
    const yaml = join(dir, 'everyharness.yaml')
    writeFileSync(
      yaml,
      readFileSync(yaml, 'utf8')
        .replace('bootstrap:\n  skill: using-kitchen-sink', 'bootstrap: generate')
        .replace('harnesses:\n', 'harnesses:\n  exclude: [muse]\n'),
    )
    writeFileSync(join(dir, '.muse-plugin/plugin.json'), '{"hand":"edited"}\n')

    const report = formatCheckReport(runCheck(dir), { dir, format: 'text', workspace: dir })
    expect(report.warnings.some((w) => /\[cursor\]|\[codex\]|\[opencode\]/.test(w))).toBe(false)
    expect(report.warnings.some((w) => w.includes('install markers') || w.includes('everyharness:install'))).toBe(true)
    expect(
      report.warnings.some((w) => w.includes('stale generated file .muse-plugin/plugin.json was hand-modified')),
    ).toBe(true)
    expect(report.warnings.some((w) => w.includes('[kimi] kimi sessionStart requires a named bootstrap skill'))).toBe(
      true,
    )
  })

  it('deduplicates deleted generated files so drift.missing is not repeated as stale', () => {
    const dir = freshFixture()
    rmSync(join(dir, 'GEMINI.md'))

    const report = formatCheckReport(runCheck(dir), { dir, format: 'github', workspace: dir })
    expect(report.stderr.some((l) => l.startsWith('drift: GEMINI.md'))).toBe(true)
    expect(report.stderr.some((l) => l.startsWith('stale:'))).toBe(false)
    expect(report.stdout).toHaveLength(1)
    expect(report.stdout[0]).toMatch(/^::error file=GEMINI\.md,title=Generated file missing::/)
  })

  it('quotes --dir in the stale annotation hint when the plugin path contains spaces', () => {
    const repo = mkdtempSync(join(tmpdir(), 'eh-check-spaces-'))
    const pluginDir = join(repo, 'plugins', 'my plugin')
    mkdirSync(join(repo, 'plugins'), { recursive: true })
    cpSync('fixtures/kitchen-sink', pluginDir, { recursive: true })
    generate(pluginDir)
    const yaml = join(pluginDir, 'everyharness.yaml')
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))

    const report = formatCheckReport(runCheck(pluginDir), { dir: pluginDir, format: 'github', workspace: repo })
    expect(report.stdout[0]).toContain('--dir "plugins/my plugin"')
  })
})
