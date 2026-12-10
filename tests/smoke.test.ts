import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, expect } from 'vitest'
import { parse } from 'yaml'

const REPO_ROOT = process.cwd()
const tempDirs: string[] = []

function makeTempDir(prefix = 'eh-smoke-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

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

describe('workflow and documentation invariants', () => {
  it('action.yml points to action/run.mjs on node24 with no nested uses', () => {
    const raw = readFileSync('action.yml', 'utf8')
    const parsed = parse(raw) as {
      runs: { using: string; main: string }
      inputs: Record<string, unknown>
      outputs: Record<string, unknown>
    }
    expect(parsed.runs).toEqual({ using: 'node24', main: 'action/run.mjs' })
    expect(Object.keys(parsed.inputs).sort()).toEqual([
      'commit-message',
      'drift',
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

  it('ci.yml runs test on Node 24 and action-dogfood across Linux and macOS', () => {
    const parsed = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
      jobs: {
        test: { steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }> }
        'action-dogfood': {
          strategy: { matrix: { os: string[] } }
          'runs-on': string
          steps: Array<{ id?: string; uses?: string; with?: Record<string, unknown>; run?: string }>
        }
      }
    }

    const testUses = parsed.jobs.test.steps.map((s) => s.uses).filter(Boolean)
    expect(testUses).toContain('actions/checkout@v6')
    expect(testUses).toContain('actions/setup-node@v6')
    const testNodeStep = parsed.jobs.test.steps.find((s) => s.uses === 'actions/setup-node@v6')
    expect(testNodeStep?.with?.['node-version']).toBe('24')

    const dogfood = parsed.jobs['action-dogfood']
    expect(dogfood.strategy.matrix.os).toEqual(['ubuntu-latest', 'macos-latest'])
    const actionStep = dogfood.steps.find((s) => s.uses === './')
    expect(actionStep?.id).toBe('eh')
    expect(actionStep?.with).toEqual({
      'working-directory': '.worktrees/ks-dogfood',
      version: 'source',
    })

    for (const step of [...parsed.jobs.test.steps, ...dogfood.steps]) {
      if (step.run) {
        expect(step.run).not.toContain('${{')
      }
    }
  })

  it('release.yml triggers only on v*.*.* tags and defines a serialized major-tag job', () => {
    const parsed = parse(readFileSync('.github/workflows/release.yml', 'utf8')) as {
      on: { push: { tags: string[] } }
      jobs: {
        publish: { permissions?: Record<string, string>; steps: Array<{ run?: string }> }
        'major-tag': {
          'runs-on': string
          needs: string
          if: string
          permissions: Record<string, string>
          concurrency: { group: string; 'cancel-in-progress': boolean }
          steps: Array<{ id?: string; if?: string; uses?: string; run?: string }>
        }
      }
    }

    expect(parsed.on.push.tags).toEqual(['v*.*.*'])
    expect(parsed.jobs.publish.permissions).toEqual({ contents: 'read', 'id-token': 'write' })
    const majorJob = parsed.jobs['major-tag']
    expect(majorJob.needs).toBe('publish')
    expect(majorJob['runs-on']).toBe('ubuntu-24.04')
    expect(majorJob.if).toContain("!contains(github.ref_name, '-')")
    expect(majorJob.permissions).toEqual({ contents: 'write' })
    expect(majorJob.concurrency.group).toBe('release-major-tag')
    expect(majorJob.concurrency['cancel-in-progress']).toBe(false)

    for (const step of [...parsed.jobs.publish.steps, ...majorJob.steps]) {
      if (step.run) {
        expect(step.run).not.toContain('${{')
      }
    }
  })

  it('release.yml major-tag check enforces monotonic SemVer and action.yml presence', () => {
    const parsed = parse(readFileSync('.github/workflows/release.yml', 'utf8')) as {
      jobs: {
        'major-tag': {
          steps: Array<{ id?: string; if?: string; run?: string }>
        }
      }
    }
    const checkStep = parsed.jobs['major-tag'].steps.find((s) => s.id === 'check-major')
    expect(checkStep?.run).toBeTruthy()
    const script = checkStep!.run!

    function setupRepo(commits: Array<{ version: string; withActionYml: boolean; tag?: string }>): {
      repo: string
      shas: string[]
    } {
      const repo = makeTempDir('eh-rel-repo-')
      const runGit = (args: string[]) =>
        execFileSync('git', args, {
          cwd: repo,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
          encoding: 'utf8',
        }).trim()

      runGit(['init', '-b', 'main'])
      symlinkSync(join(REPO_ROOT, 'action'), join(repo, 'action'), 'dir')
      const shas: string[] = []

      for (const c of commits) {
        writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'everyharness', version: c.version }) + '\n')
        if (c.withActionYml) {
          writeFileSync(join(repo, 'action.yml'), 'name: everyharness\n')
        }
        runGit(['add', 'package.json', ...(c.withActionYml ? ['action.yml'] : [])])
        runGit(['commit', '-m', `release ${c.version}`])
        const sha = runGit(['rev-parse', 'HEAD'])
        shas.push(sha)
        if (c.tag) {
          runGit(['tag', c.tag, sha])
        }
      }
      return { repo, shas }
    }

    function runCheckStep(repo: string, refName: string, sha: string) {
      const outFile = join(makeTempDir('eh-rel-out-'), 'github-output.txt')
      const res = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
        cwd: repo,
        env: {
          ...process.env,
          GITHUB_REF_NAME: refName,
          GITHUB_SHA: sha,
          GITHUB_OUTPUT: outFile,
        },
        encoding: 'utf8',
      })
      const outputs: Record<string, string> = {}
      try {
        for (const line of readFileSync(outFile, 'utf8').split(/\r?\n/)) {
          const eq = line.indexOf('=')
          if (eq !== -1) outputs[line.slice(0, eq)] = line.slice(eq + 1)
        }
      } catch {
        // output file may not exist when check fails early
      }
      return { res, outputs }
    }

    // 1. Initial v1.1.0 release creates/updates v1 with empty old_tag_ref
    {
      const { repo, shas } = setupRepo([{ version: '1.1.0', withActionYml: true, tag: 'v1.1.0' }])
      const { res, outputs } = runCheckStep(repo, 'v1.1.0', shas[0]!)
      expect(res.status).toBe(0)
      expect(outputs.should_update).toBe('true')
      expect(outputs.major_tag).toBe('v1')
      expect(outputs.old_tag_ref).toBe('')
    }

    // 2. Re-running older patch v1.1.0 when refs/tags/v1 points at 1.2.0 (via package.json OR a v1.2.0 tag on v1^{commit}) skips with notice
    {
      const { repo, shas } = setupRepo([
        { version: '1.1.0', withActionYml: true, tag: 'v1.1.0' },
        { version: '1.2.0', withActionYml: true, tag: 'v1.2.0' },
      ])
      execFileSync('git', ['tag', '-a', 'v1', '-m', 'Release v1.2.0', shas[1]!], {
        cwd: repo,
        env: { ...process.env, GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
        stdio: 'ignore',
      })
      execFileSync('git', ['checkout', '--detach', shas[0]!], { cwd: repo, stdio: 'ignore' })
      const { res, outputs } = runCheckStep(repo, 'v1.1.0', shas[0]!)
      expect(res.status).toBe(0)
      expect(outputs.should_update).toBe('false')
      expect(res.stdout).toContain('::notice::')
    }

    {
      // Even if package.json at v1^{commit} were older (e.g. 1.0.0), a v1.2.0 tag pointing at v1^{commit} blocks downgrade
      const { repo, shas } = setupRepo([
        { version: '1.0.0', withActionYml: true, tag: 'v1.2.0' },
        { version: '1.1.0', withActionYml: true, tag: 'v1.1.0' },
      ])
      execFileSync('git', ['tag', '-a', 'v1', '-m', 'Release v1.2.0', shas[0]!], {
        cwd: repo,
        env: { ...process.env, GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
        stdio: 'ignore',
      })
      const { res, outputs } = runCheckStep(repo, 'v1.1.0', shas[1]!)
      expect(res.status).toBe(0)
      expect(outputs.should_update).toBe('false')
      expect(res.stdout).toContain('::notice::')
    }

    // 3. Promotion succeeds even when an unpromoted v1.1.1 tag exists while v1 is absent or still points at 1.0.9
    {
      const { repo, shas } = setupRepo([
        { version: '1.0.9', withActionYml: true, tag: 'v1.0.9' },
        { version: '1.1.0', withActionYml: true, tag: 'v1.1.0' },
        { version: '1.1.1', withActionYml: true, tag: 'v1.1.1' },
      ])
      // 3a: v1 absent
      execFileSync('git', ['checkout', '--detach', shas[1]!], { cwd: repo, stdio: 'ignore' })
      const absentRes = runCheckStep(repo, 'v1.1.0', shas[1]!)
      expect(absentRes.res.status).toBe(0)
      expect(absentRes.outputs.should_update).toBe('true')
      expect(absentRes.outputs.old_tag_ref).toBe('')

      // 3b: v1 still points at 1.0.9
      execFileSync('git', ['tag', '-a', 'v1', '-m', 'Release v1.0.9', shas[0]!], {
        cwd: repo,
        env: { ...process.env, GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
        stdio: 'ignore',
      })
      const v1Oid = execFileSync('git', ['rev-parse', 'refs/tags/v1'], { cwd: repo, encoding: 'utf8' }).trim()
      const olderRes = runCheckStep(repo, 'v1.1.0', shas[1]!)
      expect(olderRes.res.status).toBe(0)
      expect(olderRes.outputs.should_update).toBe('true')
      expect(olderRes.outputs.old_tag_ref).toBe(v1Oid)
    }

    // 4. Numeric SemVer precedence: v1.10.0 > v1.2.0 updates when v1 points at 1.2.0, while v1.2.0 < v1.10.0 skips when v1 points at 1.10.0
    {
      const { repo, shas } = setupRepo([
        { version: '1.2.0', withActionYml: true, tag: 'v1.2.0' },
        { version: '1.10.0', withActionYml: true, tag: 'v1.10.0' },
      ])
      execFileSync('git', ['tag', '-a', 'v1', '-m', 'Release v1.2.0', shas[0]!], {
        cwd: repo,
        env: { ...process.env, GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
        stdio: 'ignore',
      })
      const higher = runCheckStep(repo, 'v1.10.0', shas[1]!)
      expect(higher.res.status).toBe(0)
      expect(higher.outputs.should_update).toBe('true')

      execFileSync('git', ['tag', '-fa', 'v1', '-m', 'Release v1.10.0', shas[1]!], {
        cwd: repo,
        env: { ...process.env, GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
        stdio: 'ignore',
      })
      execFileSync('git', ['checkout', '--detach', shas[0]!], { cwd: repo, stdio: 'ignore' })
      const lower = runCheckStep(repo, 'v1.2.0', shas[0]!)
      expect(lower.res.status).toBe(0)
      expect(lower.outputs.should_update).toBe('false')
    }

    // 5. Prerelease tag v1.2.0-rc.1 on v1^{commit} does not block stable v1.1.0 promotion, and prereleases skip major-tag update
    {
      const { repo, shas } = setupRepo([
        { version: '1.1.0', withActionYml: true, tag: 'v1.1.0' },
        { version: '1.2.0-rc.1', withActionYml: true, tag: 'v1.2.0-rc.1' },
      ])
      execFileSync('git', ['checkout', '--detach', shas[0]!], { cwd: repo, stdio: 'ignore' })
      const { res, outputs } = runCheckStep(repo, 'v1.1.0', shas[0]!)
      expect(res.status).toBe(0)
      expect(outputs.should_update).toBe('true')

      const pre = runCheckStep(repo, 'v1.2.0-rc.1', shas[1]!)
      expect(pre.res.status).toBe(0)
      expect(pre.outputs.should_update).toBe('false')
    }

    // 6. Missing action.yml fails immediately with ::error::
    {
      const { repo, shas } = setupRepo([{ version: '1.0.0', withActionYml: false, tag: 'v1.0.0' }])
      const { res } = runCheckStep(repo, 'v1.0.0', shas[0]!)
      expect(res.status).toBe(1)
      expect(res.stdout).toContain('::error::')
    }

    // 7. Update and push step creates initial v1 tag, performs leased forward update, and rejects stale lease
    {
      const pushStep = parsed.jobs['major-tag'].steps.find((s) => s.if?.includes('should_update'))
      expect(pushStep?.run).toBeTruthy()
      const bare = makeTempDir('eh-rel-bare-')
      execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' })
      const { repo, shas } = setupRepo([
        { version: '1.0.9', withActionYml: true, tag: 'v1.0.9' },
        { version: '1.1.0', withActionYml: true, tag: 'v1.1.0' },
        { version: '1.2.0', withActionYml: true, tag: 'v1.2.0' },
      ])
      execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: repo, stdio: 'ignore' })

      // 7a: Initial creation (OLD_TAG_REF='')
      const pushInit = spawnSync('bash', ['-euo', 'pipefail', '-c', pushStep!.run!], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          HOME: repo,
          MAJOR: 'v1',
          OLD_TAG_REF: '',
          GITHUB_REF_NAME: 'v1.0.9',
          GITHUB_SHA: shas[0]!,
        },
        encoding: 'utf8',
      })
      expect(pushInit.status).toBe(0)
      expect(
        execFileSync('git', ['--git-dir', bare, 'rev-parse', 'refs/tags/v1^{commit}'], { encoding: 'utf8' }).trim(),
      ).toBe(shas[0]!)
      const firstTagOid = execFileSync('git', ['--git-dir', bare, 'rev-parse', 'refs/tags/v1'], {
        encoding: 'utf8',
      }).trim()

      // 7b: Leased forward update from v1.0.9 -> v1.1.0
      const pushLeaseOk = spawnSync('bash', ['-euo', 'pipefail', '-c', pushStep!.run!], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          HOME: repo,
          MAJOR: 'v1',
          OLD_TAG_REF: firstTagOid,
          GITHUB_REF_NAME: 'v1.1.0',
          GITHUB_SHA: shas[1]!,
        },
        encoding: 'utf8',
      })
      expect(pushLeaseOk.status).toBe(0)
      expect(
        execFileSync('git', ['--git-dir', bare, 'rev-parse', 'refs/tags/v1^{commit}'], { encoding: 'utf8' }).trim(),
      ).toBe(shas[1]!)

      // 7c: Stale lease (passing firstTagOid after remote moved to v1.1.0) must be rejected
      const pushStaleLease = spawnSync('bash', ['-euo', 'pipefail', '-c', pushStep!.run!], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          HOME: repo,
          MAJOR: 'v1',
          OLD_TAG_REF: firstTagOid,
          GITHUB_REF_NAME: 'v1.2.0',
          GITHUB_SHA: shas[2]!,
        },
        encoding: 'utf8',
      })
      expect(pushStaleLease.status).not.toBe(0)
      expect(
        execFileSync('git', ['--git-dir', bare, 'rev-parse', 'refs/tags/v1^{commit}'], { encoding: 'utf8' }).trim(),
      ).toBe(shas[1]!)
    }
  })

  it('README.md documents v1.1.0 npm CLI, check commands, and Continuous Integration', () => {
    const readme = readFileSync('README.md', 'utf8')
    expect(readme).not.toContain('Not yet published to npm')
    expect(readme).toContain('**v1.1.0.**')
    expect(readme).toContain('npx everyharness check')
    expect(readme).toContain('npx everyharness generate --check')
    expect(readme).toContain('## Continuous Integration')
    expect(readme).toContain('prime-radiant-inc/everyharness@v1')
    expect(readme).toContain('GITHUB_TOKEN')
    expect(readme).toContain('drift: overwrite')
    expect(readme).toContain('drift: fail')
    expect(readme).toContain('version: manifest')
    expect(readme).toContain('### Without Third-Party Actions (Plain CLI)')
    expect(readme).toContain('npx --yes everyharness@1.1.0 check --format github')
    expect(readme).toContain('npx everyharness@1 check')
    for (const key of [
      'mode',
      'version',
      'drift',
      'working-directory',
      'commit-message',
      'changed',
      'committed',
      'commit-sha',
      'resolved-version',
    ]) {
      expect(readme).toContain(`\`${key}\``)
    }
  })

  it('docs/INDEX.md keeps doc-index sentinels, updates README.md Owns, and indexes Action docs', () => {
    const index = readFileSync('docs/INDEX.md', 'utf8')
    const beginIdx = index.indexOf('<!-- doc-index:begin -->')
    const endIdx = index.indexOf('<!-- doc-index:end -->')
    expect(beginIdx).toBeGreaterThan(-1)
    expect(endIdx).toBeGreaterThan(beginIdx)

    const table = index.slice(beginIdx, endIdx)
    const readmeRow = table.split('\n').find((line) => line.startsWith('| `README.md` |'))
    expect(readmeRow).toBeTruthy()
    expect(readmeRow).toContain('src/check.ts')
    expect(readmeRow).toContain('action.yml')
    expect(readmeRow).toContain('action/**')

    expect(table).toContain('`docs/superpowers/specs/2026-12-10-github-action-design.md`')
    expect(table).toContain('`docs/superpowers/plans/2026-12-10-github-action.md`')
  })
})
