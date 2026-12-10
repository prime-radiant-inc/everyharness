import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, chmodSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileSet, deepMerge, assertContainedPath } from '../src/fileset.js'
import { saveManifest, checkDrift, buildManifest, isAllowedOutputPath, MANIFEST_PATH } from '../src/manifest.js'
import { ConfigError } from '../src/config.js'

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'eh-manifest-'))
}

describe('writeFileSet', () => {
  it('writes nested files and marks executables', () => {
    const dir = tmp()
    writeFileSet(dir, [
      { path: 'a/b/c.json', content: '{}' },
      { path: 'hooks/session-start', content: '#!/bin/bash\n', executable: true },
    ])
    expect(readFileSync(join(dir, 'a/b/c.json'), 'utf8')).toBe('{}')
    expect(statSync(join(dir, 'hooks/session-start')).mode & 0o111).not.toBe(0)
  })

  it('rejects a relative path that escapes root', () => {
    const dir = tmp()
    expect(() => writeFileSet(dir, [{ path: '../escape.txt', content: 'x' }])).toThrowError(ConfigError)
    expect(() => writeFileSet(dir, [{ path: '../escape.txt', content: 'x' }])).toThrowError(/\.\.\/escape\.txt/)
    expect(existsSync(join(dir, '..', 'escape.txt'))).toBe(false)
  })

  it('rejects an absolute path', () => {
    const dir = tmp()
    expect(() => writeFileSet(dir, [{ path: '/etc/escape.txt', content: 'x' }])).toThrowError(ConfigError)
    expect(() => writeFileSet(dir, [{ path: '/etc/escape.txt', content: 'x' }])).toThrowError(/\/etc\/escape\.txt/)
  })

  it('writes nothing when a later file in the set has a bad path', () => {
    const dir = tmp()
    expect(() =>
      writeFileSet(dir, [
        { path: 'good.txt', content: 'fine' },
        { path: '../escape.txt', content: 'x' },
      ]),
    ).toThrowError(ConfigError)
    expect(existsSync(join(dir, 'good.txt'))).toBe(false)
  })

  it('writeFileSet and checkDrift reject symlinked files and symlinked parent directories escaping root', () => {
    const outside = mkdtempSync(join(tmpdir(), 'eh-outside-'))
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    const dir = tmp()
    symlinkSync(outside, join(dir, 'escaped-dir'))
    expect(() => writeFileSet(dir, [{ path: 'escaped-dir/pwn.txt', content: 'x' }])).toThrow(ConfigError)

    writeFileSet(dir, [{ path: 'gen/one.txt', content: 'one' }])
    saveManifest(dir, [{ path: 'gen/one.txt', content: 'one' }], '1.1.0')
    rmSync(join(dir, 'gen/one.txt'))
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'gen/one.txt'))
    expect(() => checkDrift(dir)).toThrow(ConfigError)
  })

  it('writeFileSet clears an accidental executable bit on non-executable generated files', () => {
    const dir = tmp()
    writeFileSet(dir, [{ path: 'docs/guide.md', content: '# guide\n', executable: true }])
    expect(statSync(join(dir, 'docs/guide.md')).mode & 0o111).not.toBe(0)

    writeFileSet(dir, [{ path: 'docs/guide.md', content: '# guide\n' }])
    expect(statSync(join(dir, 'docs/guide.md')).mode & 0o111).toBe(0)
  })

  it('assertContainedPath rejects empty paths, control chars, dangling symlinks, and symlinked target files inside root', () => {
    const dir = tmp()
    expect(() => assertContainedPath(dir, '')).toThrow(ConfigError)
    expect(() => assertContainedPath(dir, '.')).toThrow(ConfigError)
    for (const bad of ['gen/bad\0.txt', 'gen/bad\nline.txt', 'gen/bad\r.txt', 'gen/bad\t.txt', 'gen/bad\x7f.txt']) {
      expect(() => assertContainedPath(dir, bad)).toThrow(ConfigError)
    }

    writeFileSet(dir, [{ path: 'gen/real.txt', content: 'real' }])
    symlinkSync(join(dir, 'gen/real.txt'), join(dir, 'gen/internal-link.txt'))
    expect(() => assertContainedPath(dir, 'gen/internal-link.txt')).toThrow(ConfigError)

    symlinkSync(join(dir, 'nonexistent-target'), join(dir, 'dangling-dir'))
    expect(() => assertContainedPath(dir, 'dangling-dir/file.txt')).toThrow(ConfigError)

    symlinkSync(join(dir, 'nonexistent.txt'), join(dir, 'dangling-file.txt'))
    expect(() => assertContainedPath(dir, 'dangling-file.txt')).toThrow(ConfigError)
  })
})

describe('deepMerge', () => {
  it('merges nested objects, replaces arrays and scalars', () => {
    expect(
      deepMerge(
        { a: { b: 1, c: [1, 2] }, d: 'x' },
        { a: { c: [3] }, d: 'y', e: true },
      ),
    ).toEqual({ a: { b: 1, c: [3] }, d: 'y', e: true })
  })

  it('deletes keys when override value is null', () => {
    expect(deepMerge({ a: 1, b: 2 }, { b: null })).toEqual({ a: 1 })
  })

  it('deletes nested keys when override value is null', () => {
    expect(deepMerge({ a: { x: 1, y: 2 } }, { a: { y: null } })).toEqual({ a: { x: 1 } })
  })

  it('ignores null delete when key does not exist in base', () => {
    expect(deepMerge({ a: 1 }, { b: null })).toEqual({ a: 1 })
  })

  it('replaces non-object base with nested null delete', () => {
    expect(deepMerge({ a: 1 }, { a: { b: null } })).toEqual({ a: {} })
  })

  it('strips nested nulls when the parent key is absent from base', () => {
    expect(deepMerge({}, { a: { b: null, c: 1 } })).toEqual({ a: { c: 1 } })
  })

  it('strips deeply nested nulls when no ancestor key exists in base', () => {
    expect(deepMerge({}, { a: { b: { c: null, d: 1 } } })).toEqual({ a: { b: { d: 1 } } })
  })

  it('leaves nulls inside arrays untouched — arrays are opaque to the sentinel', () => {
    expect(deepMerge({}, { a: [null, 1] })).toEqual({ a: [null, 1] })
  })
})

describe('manifest + drift', () => {
  const files = [
    { path: 'gen/one.txt', content: 'one' },
    { path: 'gen/two.txt', content: 'two' },
  ]

  it('round-trips a clean generation', () => {
    const dir = tmp()
    writeFileSet(dir, files)
    saveManifest(dir, files, '0.1.0')
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST_PATH), 'utf8'))
    expect(parsed.schema).toBe(1)
    expect(Object.keys(parsed.files).sort()).toEqual(['gen/one.txt', 'gen/two.txt'])
    expect(parsed.files['gen/one.txt']).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(checkDrift(dir)).toEqual({ missing: [], modified: [], clean: true })
  })

  it('records the executable bit in manifest entries', () => {
    const dir = tmp()
    const filesWithExec = [
      { path: 'gen/one.txt', content: 'one' },
      { path: 'hooks/session-start', content: '#!/bin/bash\n', executable: true },
    ]
    writeFileSet(dir, filesWithExec)
    saveManifest(dir, filesWithExec, '0.1.0')
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST_PATH), 'utf8'))
    expect(parsed.files['hooks/session-start']).toEqual({
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      executable: true,
    })
    expect(parsed.files['gen/one.txt']).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  it('flags exec-bit changes as drift', () => {
    const dir = tmp()
    const filesWithExec = [
      { path: 'gen/one.txt', content: 'one' },
      { path: 'hooks/session-start', content: '#!/bin/bash\n', executable: true },
    ]
    writeFileSet(dir, filesWithExec)
    saveManifest(dir, filesWithExec, '0.1.0')
    chmodSync(join(dir, 'hooks/session-start'), 0o644)
    chmodSync(join(dir, 'gen/one.txt'), 0o755)
    const report = checkDrift(dir)
    expect(report.clean).toBe(false)
    expect(report.modified.sort()).toEqual(['gen/one.txt', 'hooks/session-start'])
  })

  it('skips exec-bit drift when checkExecBit is false', () => {
    const dir = tmp()
    const files = [{ path: 'hooks/run', content: '#!/bin/bash\n', executable: true }]
    writeFileSet(dir, files)
    saveManifest(dir, files, '0.1.0')
    chmodSync(join(dir, 'hooks/run'), 0o644)
    expect(checkDrift(dir).modified).toEqual(['hooks/run'])
    expect(checkDrift(dir, { checkExecBit: false }).modified).toEqual([])
  })

  it('detects hand-edits and deletions', () => {
    const dir = tmp()
    writeFileSet(dir, files)
    saveManifest(dir, files, '0.1.0')
    writeFileSync(join(dir, 'gen/one.txt'), 'tampered')
    rmSync(join(dir, 'gen/two.txt'))
    const report = checkDrift(dir)
    expect(report.clean).toBe(false)
    expect(report.modified).toEqual(['gen/one.txt'])
    expect(report.missing).toEqual(['gen/two.txt'])
  })

  it('throws when no manifest exists', () => {
    expect(() => checkDrift(tmp())).toThrowError(/no generation manifest/i)
  })

  it('reports a corrupt manifest file as a ConfigError', () => {
    const dir = tmp()
    mkdirSync(join(dir, '.everyharness'), { recursive: true })
    writeFileSync(join(dir, MANIFEST_PATH), 'not json')
    expect(() => checkDrift(dir)).toThrowError(ConfigError)
    expect(() => checkDrift(dir)).toThrowError(/not valid JSON/)
  })

  it('chains the original SyntaxError as .cause for a corrupt manifest file', () => {
    const dir = tmp()
    mkdirSync(join(dir, '.everyharness'), { recursive: true })
    writeFileSync(join(dir, MANIFEST_PATH), 'not json')
    try {
      checkDrift(dir)
      expect.unreachable('checkDrift should have thrown')
    } catch (e) {
      expect((e as ConfigError).cause).toBeInstanceOf(SyntaxError)
    }
  })

  it('reports a manifest with the wrong shape as a ConfigError', () => {
    const dir = tmp()
    mkdirSync(join(dir, '.everyharness'), { recursive: true })
    writeFileSync(join(dir, MANIFEST_PATH), '{"schema":1}')
    expect(() => checkDrift(dir)).toThrowError(ConfigError)
    expect(() => checkDrift(dir)).toThrowError(/unrecognized format/)
  })

  it('buildManifest sorts entries and records sha256 and executable flags', () => {
    const m = buildManifest(
      [
        { path: 'z.txt', content: 'z' },
        { path: 'a.sh', content: '#!/bin/sh\n', executable: true },
      ],
      '1.1.0',
    )
    expect(m.schema).toBe(1)
    expect(m.tool).toBe('everyharness@1.1.0')
    expect(Object.keys(m.files)).toEqual(['a.sh', 'z.txt'])
    expect(m.files['a.sh'].executable).toBe(true)
    expect(m.files['z.txt'].executable).toBeUndefined()
  })

  it('isAllowedOutputPath accepts all built-in adapter/doc outputs and rejects source or arbitrary repo paths', () => {
    for (const ok of [
      '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', '.codex-plugin/plugin.json',
      '.devin-plugin/plugin.json', '.kimi-plugin/plugin.json', '.hermes-plugin/plugin.yaml',
      '.muse-plugin/plugin.json', '.agents/plugins/marketplace.json', '.opencode/plugins/p.js',
      '.pi/extensions/p.ts', 'hooks/everyharness/session-start', 'docs/install/codex.md',
      'docs/support-matrix.md', 'commands/hello.toml', 'package.json', 'plugin.json',
      'mcp.json', 'gemini-extension.json', 'GEMINI.md',
    ]) expect(isAllowedOutputPath(ok)).toBe(true)

    for (const bad of [
      '', '/', '/plugin.json', 'everyharness.yaml', 'src/index.ts', 'README.md',
      '.everyharness/manifest.json', 'commands/hello.md', 'commands/nested/hello.toml',
      'skills/a/SKILL.md', '.git/config', '.claude-plugin/../src/index.ts',
      '.claude-plugin\\plugin.json', '.claude-plugin/',
      '.claude-plugin/plugin\0.json', '.claude-plugin/plugin\n.json',
      'commands/hello\r.toml', 'commands/hello\t.toml', 'docs/install/a\x7f.md',
    ]) expect(isAllowedOutputPath(bad)).toBe(false)
  })
})
