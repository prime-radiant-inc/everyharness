import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { parse } from 'yaml'

describe('toolchain', () => {
  it('runs TypeScript tests', () => {
    const answer: number = 42
    expect(answer).toBe(42)
  })
})

describe('version consistency', () => {
  it('TOOL_VERSION matches package.json', async () => {
    const { TOOL_VERSION } = await import('../src/generate.js')
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
    expect(TOOL_VERSION).toBe(pkg.version)
  })
})

describe('action and workflow structure', () => {
  it('action.yml defines node24 runner with 4 inputs and 4 outputs', () => {
    const parsed = parse(readFileSync('action.yml', 'utf8')) as {
      runs: { using: string; main: string }
      inputs: Record<string, unknown>
      outputs: Record<string, unknown>
    }
    expect(parsed.runs).toEqual({ using: 'node24', main: 'action/run.mjs' })
    expect(Object.keys(parsed.inputs).sort()).toEqual([
      'commit-message',
      'mode',
      'version',
      'working-directory',
    ])
    expect(Object.keys(parsed.outputs).sort()).toEqual([
      'changed',
      'commit-sha',
      'committed',
      'resolved-version',
    ])
  })

  it('ci.yml dogfoods local Action via packed tarball across Linux and macOS', () => {
    const parsed = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        'action-dogfood': {
          strategy: { matrix: { os: string[] } }
          steps: Array<{ id?: string; uses?: string; with?: Record<string, unknown>; run?: string }>
        }
      }
    }
    const dogfood = parsed.jobs['action-dogfood']
    expect(dogfood.strategy.matrix.os).toEqual(['ubuntu-latest', 'macos-latest'])
    const actionStep = dogfood.steps.find((s) => s.uses === './')
    expect(actionStep?.id).toBe('eh')
    expect(actionStep?.with?.['working-directory']).toBe('.worktrees/ks-dogfood')
    expect(String(actionStep?.with?.version)).toMatch(/^file:/)
    for (const step of dogfood.steps) {
      if (step.run) expect(step.run).not.toContain('${{')
    }
  })

  it('release.yml triggers on v*.*.* tags and defines publish and major-tag jobs', () => {
    const parsed = parse(readFileSync('.github/workflows/release.yml', 'utf8')) as {
      on: { push: { tags: string[] } }
      jobs: {
        publish: { permissions?: Record<string, string>; steps: Array<{ run?: string }> }
        'major-tag': {
          needs: string
          if: string
          permissions: Record<string, string>
          steps: Array<{ run?: string }>
        }
      }
    }
    expect(parsed.on.push.tags).toEqual(['v*.*.*'])
    expect(parsed.jobs.publish.permissions).toEqual({ contents: 'read', 'id-token': 'write' })
    expect(parsed.jobs['major-tag'].needs).toBe('publish')
    expect(parsed.jobs['major-tag'].if).toContain("!contains(github.ref_name, '-')")
    expect(parsed.jobs['major-tag'].permissions).toEqual({ contents: 'write' })
    for (const step of [...parsed.jobs.publish.steps, ...parsed.jobs['major-tag'].steps]) {
      if (step.run) expect(step.run).not.toContain('${{')
    }
  })

  it('docs/INDEX.md owns action.yml, action/**, and src/check.ts on README.md', () => {
    const index = readFileSync('docs/INDEX.md', 'utf8')
    const readmeRow = index.split('\n').find((line) => line.startsWith('| `README.md` |'))
    expect(readmeRow).toContain('src/check.ts')
    expect(readmeRow).toContain('action.yml')
    expect(readmeRow).toContain('action/**')
  })
})
