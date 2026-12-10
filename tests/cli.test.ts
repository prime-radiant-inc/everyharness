import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, cpSync, writeFileSync, readFileSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TOOL_VERSION } from '../src/generate.js'

// The only test file allowed to shell out: it exercises the built dist/cli.js
// binary directly (spawnSync) to prove the process-level exit-code contract,
// which the in-process unit tests (generate.test.ts, validate.test.ts) can't
// observe since they call the exported functions instead of the CLI.
const REPO_ROOT = process.cwd()
const CLI = join(REPO_ROOT, 'dist', 'cli.js')

function tmpPluginDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eh-cli-'))
  cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), dir, { recursive: true })
  return dir
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' })
}

describe('CLI end-to-end', () => {
  // dist/cli.js is built once via tests/global-setup.ts (vitest globalSetup),
  // before any test file runs.
  it('generate exits 0 and reports 12 harnesses with all adapter names', () => {
    const dir = tmpPluginDir()
    const result = runCli(['generate'], dir)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Generated')
    expect(result.stdout).toContain('12 harness')
    expect(result.stdout).toContain('claude-code')
    expect(result.stdout).toContain('cursor')
    expect(result.stdout).toContain('codex')
    expect(result.stdout).toContain('devin')
    expect(result.stdout).toContain('kimi')
    expect(result.stdout).toContain('gemini')
    expect(result.stdout).toContain('opencode')
    expect(result.stdout).toContain('pi')
    expect(result.stdout).toContain('hermes')
    expect(result.stdout).toContain('muse')
    expect(result.stdout).toContain('agent-plugins-1.0')
    expect(result.stdout).toContain('agents-marketplace')
  })

  it('prints "README.md install section updated" when the fixture README has install markers, and omits it on the idempotent second run', () => {
    const dir = tmpPluginDir()
    const first = runCli(['generate'], dir)
    expect(first.status).toBe(0)
    expect(first.stdout).toContain('README.md install section updated')

    const second = runCli(['generate'], dir)
    expect(second.status).toBe(0)
    expect(second.stdout).not.toContain('README.md install section updated')
  })

  it('validate on a freshly generated plugin exits 0 clean', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const result = runCli(['validate'], dir)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('validate: clean')
  })

  it('validate exits 1 with the same config-error message as generate when everyharness.yaml is v1 syntax (issue #10)', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const yamlPath = join(dir, 'everyharness.yaml')
    const yaml = readFileSync(yamlPath, 'utf8')
    writeFileSync(yamlPath, yaml.replace('bootstrap:\n  skill: using-kitchen-sink', 'bootstrap:\n  generate: true'))

    const validateResult = runCli(['validate'], dir)
    expect(validateResult.status).toBe(1)
    expect(validateResult.stderr).toContain('error:')
    expect(validateResult.stderr).toMatch(/bootstrap is now a tagged value/)

    const generateResult = runCli(['generate'], dir)
    expect(generateResult.status).toBe(1)
    expect(generateResult.stderr).toBe(validateResult.stderr)
  })

  it('prints one "pruned: <path>" line per removed file before the summary count line', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const yamlPath = join(dir, 'everyharness.yaml')
    const yaml = readFileSync(yamlPath, 'utf8')
    writeFileSync(yamlPath, yaml.replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))

    const result = runCli(['generate'], dir)

    expect(result.status).toBe(0)
    const geminiExtIndex = result.stdout.indexOf('pruned: gemini-extension.json')
    const geminiMdIndex = result.stdout.indexOf('pruned: GEMINI.md')
    const geminiCommandIndex = result.stdout.indexOf('pruned: commands/ks-hello.toml')
    const geminiInstallDocIndex = result.stdout.indexOf('pruned: docs/install/gemini.md')
    const countIndex = result.stdout.indexOf('Pruned 4 stale file(s)')
    expect(geminiExtIndex).toBeGreaterThanOrEqual(0)
    expect(geminiMdIndex).toBeGreaterThanOrEqual(0)
    expect(geminiCommandIndex).toBeGreaterThanOrEqual(0)
    expect(geminiInstallDocIndex).toBeGreaterThanOrEqual(0)
    expect(countIndex).toBeGreaterThan(geminiExtIndex)
    expect(countIndex).toBeGreaterThan(geminiMdIndex)
    expect(countIndex).toBeGreaterThan(geminiCommandIndex)
    expect(countIndex).toBeGreaterThan(geminiInstallDocIndex)
  })

  it('second generate run prunes nothing and validate exits 0', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const secondRun = runCli(['generate'], dir)
    expect(secondRun.status).toBe(0)
    expect(secondRun.stdout).not.toContain('Pruned')
    const validateResult = runCli(['validate'], dir)
    expect(validateResult.status).toBe(0)
  })

  it('validate exits 3 and reports drift after the manifest is tampered with', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ tampered: true }))
    const result = runCli(['validate'], dir)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('drift:')
  })

  it('generate exits 1 with a config error when everyharness.yaml is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eh-cli-'))
    const result = runCli(['generate'], dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('error:')
  })

  it('generate refuses a pre-existing hand-written file, and --force overwrites it', () => {
    const dir = tmpPluginDir()
    writeFileSync(join(dir, 'GEMINI.md'), 'hand-written content, not generated\n')

    const refused = runCli(['generate'], dir)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('refusing to overwrite')

    const forced = runCli(['generate', '--force'], dir)
    expect(forced.status).toBe(0)
    expect(forced.stdout).toContain('Generated')
  })

  it('bump <version> exits 0 and rewrites the version everywhere', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const result = runCli(['bump', '9.9.9'], dir)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Bumping to 9.9.9')
    expect(result.stdout).toContain('All clear')
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version).toBe('9.9.9')
    expect(JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).version).toBe('9.9.9')
  })

  it('bump --check exits 0 clean and exits 3 on drift', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)

    const clean = runCli(['bump', '--check'], dir)
    expect(clean.status).toBe(0)
    expect(clean.stdout).toContain('in sync')

    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), '{"tampered": true}\n')
    const drift = runCli(['bump', '--check'], dir)
    expect(drift.status).toBe(3)
    expect(drift.stdout).toContain('DRIFT DETECTED')
  })

  it('bump --audit exits 0 and flags an undeclared version reference', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    writeFileSync(join(dir, 'notes.txt'), 'we shipped 0.1.0 today\n')
    const result = runCli(['bump', '--audit'], dir)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('notes.txt')
  })

  it('bump rejects a non-semver version with exit 1', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const result = runCli(['bump', 'not-a-version'], dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('semver')
  })

  it('bump with no version and no flag exits 1', () => {
    const dir = tmpPluginDir()
    const result = runCli(['bump'], dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('exactly one')
  })

  it('init → generate → validate happy path exits 0 at each step', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eh-cli-e2e-'))

    const initResult = runCli(['init'], dir)
    expect(initResult.status).toBe(0)
    expect(initResult.stdout).toContain('created: everyharness.yaml')
    expect(initResult.stdout).toContain('created: skills/getting-started/SKILL.md')
    expect(initResult.stdout).toContain('Generated')

    const validateResult = runCli(['validate'], dir)
    expect(validateResult.status).toBe(0)
    expect(validateResult.stdout).toContain('validate: clean')
  })

  it('generate --check exits 0 when generated files are fresh', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)

    const result = runCli(['generate', '--check'], dir)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('generate --check: fresh')
  })

  it('generate --check exits 3 on stale files without mutating disk', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)

    const yamlPath = join(dir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    const beforeManifest = readFileSync(join(dir, '.everyharness', 'manifest.json'), 'utf8')

    const stale = runCli(['generate', '--check'], dir)
    expect(stale.status).toBe(3)
    expect(stale.stderr).toContain('GEMINI.md')
    expect(readFileSync(join(dir, '.everyharness', 'manifest.json'), 'utf8')).toBe(beforeManifest)
  })

  it('generate --check --force exits 1 with a clear error', () => {
    const dir = tmpPluginDir()
    const res = runCli(['generate', '--check', '--force'], dir)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('--check and --force cannot be used together')
  })

  it('generate --check reports CLI version skew when stale manifest used an older tool', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const manifestPath = join(dir, '.everyharness', 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.tool = 'everyharness@0.9.0'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const yamlPath = join(dir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))

    const stale = runCli(['generate', '--check'], dir)
    expect(stale.status).toBe(3)
    expect(stale.stderr).toContain(
      `manifest was generated with everyharness@0.9.0, current CLI is everyharness@${TOOL_VERSION}`,
    )
  })

  it('check exits 0 cleanly without adapter warning spam and matches --format text', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)

    const defaultRes = runCli(['check'], dir)
    const textRes = runCli(['check', '--format', 'text'], dir)
    expect(defaultRes.status).toBe(0)
    expect(defaultRes.stdout).toContain('check: clean')
    expect(defaultRes.stderr).toBe('')
    expect(textRes.stdout).toBe(defaultRes.stdout)
  })

  it('check rejects unknown --format values with exit 1', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const res = runCli(['check', '--format', 'json'], dir)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('invalid --format "json"')
  })

  it('check exits 3 when config makes generated files stale', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    const yamlPath = join(dir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))

    const res = runCli(['check'], dir)
    expect(res.status).toBe(3)
    expect(res.stderr).toContain('stale:')
  })

  it('check exits 3 when release.json version disagrees with everyharness.yaml', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')

    const res = runCli(['check'], dir)
    expect(res.status).toBe(3)
    expect(res.stderr).toContain('version: release.json')
  })

  it('check exits 2 when only schema errors exist', () => {
    const dir = tmpPluginDir()
    const yamlPath = join(dir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
    runCli(['generate'], dir)

    const res = runCli(['check'], dir)
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('schema:')
  })

  it('check reports a hand-edited generated file once as drift without duplicating stale', () => {
    const dir = tmpPluginDir()
    runCli(['generate'], dir)
    writeFileSync(join(dir, 'GEMINI.md'), 'hand tampered\n')

    const textRes = runCli(['check'], dir)
    expect(textRes.status).toBe(3)
    expect(textRes.stderr).toContain('drift: GEMINI.md was modified after generation')
    expect(textRes.stderr).not.toContain('stale:')

    const ghRes = runCli(['check', '--format', 'github'], dir)
    expect(ghRes.status).toBe(3)
    const annotations = ghRes.stdout.trim().split('\n').filter((l) => l.startsWith('::error'))
    expect(annotations).toHaveLength(1)
    expect(annotations[0]).toMatch(/^::error file=GEMINI\.md,title=Generated file drifted::/)
  })

  it('check --format github emits file-targeted annotations for drift, version, stale, and schema errors', () => {
    const dir = tmpPluginDir()
    const yamlPath = join(dir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('    manifest:\n', '    manifest:\n      name: null\n'))
    runCli(['generate'], dir)
    writeFileSync(
      yamlPath,
      readFileSync(yamlPath, 'utf8').replace('Fixture plugin exercising every component type', 'Updated 100%'),
    )
    writeFileSync(join(dir, 'GEMINI.md'), 'hand tampered\n')
    writeFileSync(join(dir, 'release.json'), JSON.stringify({ version: '9.9.9' }) + '\n')

    const res = runCli(['check', '--format', 'github'], dir)
    expect(res.status).toBe(3)
    expect(res.stderr).toContain('drift: GEMINI.md')

    const annotations = res.stdout.trim().split('\n').filter((l) => l.startsWith('::error'))
    expect(annotations.some((a) => a.startsWith('::error file=GEMINI.md,title=Generated file drifted::'))).toBe(true)
    expect(annotations.some((a) => a.startsWith('::error file=release.json,title=Version mismatch::'))).toBe(true)
    expect(annotations.some((a) => a.startsWith('::error file=everyharness.yaml,title=Stale generated files::'))).toBe(true)
    expect(
      annotations.some((a) => a.startsWith('::error file=.claude-plugin/plugin.json,title=Schema validation error::')),
    ).toBe(true)
  })

  it('check --format github escapes ConfigError workflow-command characters and keeps stderr single-line', () => {
    const dir = tmpPluginDir()
    writeFileSync(
      join(dir, 'everyharness.yaml'),
      'name: test\nversion: "1.0.0"\ndescription: test\nharnesses:\n  "bad\\n::error::forged\\n100%": {}\n',
    )

    const res = runCli(['check', '--format', 'github'], dir)
    expect(res.status).toBe(1)
    expect(res.stdout).toMatch(
      /^::error file=everyharness\.yaml,title=Configuration error::.*%0A::error::forged%0A.*100%25/,
    )
    expect(res.stderr.split('\n').some((line) => line.startsWith('::error::'))).toBe(false)
  })

  it('check --format github resolves workspace-relative annotation paths even when cwd is a subdirectory', () => {
    const repo = mkdtempSync(join(tmpdir(), 'eh-cli-monorepo-'))
    const pluginDir = join(repo, 'packages', 'my-plugin')
    mkdirSync(join(repo, 'packages'), { recursive: true })
    cpSync(join(REPO_ROOT, 'fixtures', 'kitchen-sink'), pluginDir, { recursive: true })
    runCli(['generate'], pluginDir)
    writeFileSync(join(pluginDir, 'GEMINI.md'), 'hand tampered\n')

    const fromSubdirWithWorkspace = runCli(['check', '--format', 'github'], pluginDir, {
      ...process.env,
      GITHUB_WORKSPACE: repo,
    })
    expect(fromSubdirWithWorkspace.stdout).toContain(
      '::error file=packages/my-plugin/GEMINI.md,title=Generated file drifted::',
    )

    const outsideCwd = runCli(['check', '--dir', pluginDir, '--format', 'github'], mkdtempSync(join(tmpdir(), 'eh-cli-other-')), {
      ...process.env,
      GITHUB_WORKSPACE: '',
    })
    expect(outsideCwd.stdout).toContain(
      `::error file=${join(realpathSync(pluginDir), 'GEMINI.md')},title=Generated file drifted::`,
    )
  })
})
