# everyharness GitHub Action Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship CLI `1.1.0` (`everyharness generate --check`, `everyharness check`, symlink/namespace manifest guards) and a zero-dependency Node 24 GitHub Action (`uses: prime-radiant-inc/everyharness@v1`) supporting read-only `check` and leased-push `commit` modes, monotonic `v1` release-tag promotion, and CI documentation.

**Architecture:** Freshness checking moves into core TypeScript (`checkGenerate` + `runCheck`), comparing the complete expected generation manifest (ignoring only `tool`), file bytes, POSIX exec bits, and `README.md` marker injection in memory without writing to disk. The GitHub Action (`action.yml` -> `action/run.mjs` + `action/lib.mjs`, pure Node 24 built-ins with zero nested Actions) resolves an `everyharness >= 1.1.0` CLI from npm or `source`, delegates `mode: check` to `everyharness check`, and implements `mode: commit` with clean-tree preconditions, manifest-scoped staging, `100755` git-tree verification, and `--force-with-lease` fast-forward pushes.

**Tech Stack:** TypeScript 5.9 (strict ESM / NodeNext), Node `>=20` (CLI) / `node24` (GitHub Action runtime), `commander` / `yaml` / `zod` / `ajv`, `vitest`.

**Spec:** `docs/superpowers/specs/2026-12-10-github-action-design.md`

## Global Constraints

- Runtime deps in `package.json` stay strictly `ajv`, `commander`, `yaml`, and `zod`; `action/*.mjs` uses **only** Node built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:os`, `node:url`).
- `action.yml` uses `runs: { using: 'node24', main: 'action/run.mjs' }` with **zero** nested `uses:` steps; `dist/` remains gitignored.
- Supported Action runner platforms in v1: Linux and macOS only (`process.platform === 'win32'` exits `1` immediately after writing default outputs).
- Minimum CLI version accepted by the Action: `>= 1.1.0`; `package.json`, `package-lock.json`, and `TOOL_VERSION` (`src/generate.ts`) must all equal `'1.1.0'`.
- All `npm install` and `npm ci` invocations launched by the Action must pass `--ignore-scripts --no-audit --no-fund`.
- Action inputs are read exclusively from `process.env['INPUT_<UPPER-NAME>']` (preserving hyphens, e.g. `INPUT_WORKING-DIRECTORY`) and passed to child processes as argument arrays (`spawnSync`), never shell-interpolated strings.
- Outputs (`changed`, `committed`, `commit-sha`, `resolved-version`) must be written to `$GITHUB_OUTPUT` on **every** exit path once `action/run.mjs` starts.
- Error workflow commands (`::error ...::...`) must escape `%`, `\r`, `\n` (and `:`, `,` in properties) and emit at most `10` annotations per run; `$GITHUB_STEP_SUMMARY` output must stay under `1 MiB`.
- Existing `validate` and `bump --check` CLI semantics and exit codes (`0` clean, `1` config/manifest error, `2` schema error, `3` drift) remain backward-compatible.
- Do not modify `docs/BROCHURE.md` or `docs/index.html` (`superpowers-docs` stamp-SHA governed).

## Review Focus

1. **Monorepo nested or trailing-slash `working-directory` (e.g. `./packages/my-plugin/`) in `mode: commit`:** `allowedCommitPaths`, `git diff-tree`, and `git ls-tree` `100755` checks must normalize paths relative to the **git repository root** (POSIX slashes), not `<workdir>`, or staging and pre-push assertions fail outside `.`. *(Pinned in Task 4.)*
2. **Untracked files in sibling monorepo directories during `mode: commit`:** an untracked file outside `<workdir>` (e.g. `packages/other/build.log`) must neither block `mode: commit` nor be staged into the bot commit, while any staged index change anywhere in the repo must block. *(Pinned in Task 4.)*
3. **SemVer prerelease and multi-digit numeric precedence (`1.10.0 > 1.2.0`, `1.1.0-rc.1 < 1.1.0`, `1.2.0-alpha.1 > 1.1.0`):** `1.1.0-rc.1` must fail the `>= 1.1.0` floor and `1.2.0-alpha.1` in `manifest.json` must trigger the no-downgrade guard against CLI `1.1.0`. *(Pinned in Task 3.)*
4. **Multiline stderr and special characters (`%`, `\r`, `\n`, `:`, `,`) in workflow annotations:** newlines or colons in error messages or file paths must be percent-encoded so they cannot split lines or inject forged workflow commands. *(Pinned in Task 3.)*
5. **Forged `.everyharness/manifest.json` claiming ownership of `mcp.json` when `components.mcp: mcp.json`:** `mcp.json` is in the output namespace, so checking `isAllowedOutputPath` without also checking `!isSourcePath(path, config)` would let `generate` prune the user's source `mcp.json`; both checks must apply together. *(Pinned in Task 1.)*

---

## File Structure

- `src/fileset.ts` — modify: add `assertContainedPath(root, relPath)` enforcing lexical + `realpathSync` ancestor containment and rejecting symlink target files.
- `src/manifest.ts` — modify: export `buildManifest(files, toolVersion)` and `isAllowedOutputPath(path)`, and enforce `assertContainedPath` in `checkDrift`.
- `src/docs-emit.ts` — modify: add `{ dryRun?: boolean }` option to `injectReadme`.
- `src/generate.ts` — modify: export `isSourcePath`, harden `prior.files` trust/pruning against symlinks/source-paths/non-namespace paths, add `checkGenerate` (`generate --check`), and bump `TOOL_VERSION` to `'1.1.0'`.
- `src/validate.ts` — modify: validate every recorded manifest path against `assertContainedPath`, `!isSourcePath`, and `isAllowedOutputPath` before drift/schema checks.
- `src/check.ts` — create: `runCheck(root)` combining `validate`, `bumpCheck`, and `checkGenerate` with exit precedence `1 > 3 > 2 > 0`.
- `src/cli.ts` — modify: add `--check` option to `generate` and add `check` subcommand.
- `package.json` / `package-lock.json` — modify: bump version to `1.1.0`.
- `action.yml` — create: Node 24 GitHub Action manifest at repo root.
- `action/lib.mjs` — create: testable zero-dependency ESM implementation (SemVer, annotation escaping, version resolver, `mode: check`, `mode: commit`).
- `action/run.mjs` — create: thin CLI entrypoint invoking `runAction()` from `./lib.mjs`.
- `.github/workflows/ci.yml` — modify: add `action-dogfood` job on `ubuntu-latest` and `macos-latest` using `uses: ./` with `version: source`.
- `.github/workflows/release.yml` — modify: narrow tag trigger to `v*.*.*` and add serialized monotonic `major-tag` (`v1`) promotion job.
- `README.md` / `docs/INDEX.md` — modify: refresh 1.1/npm status, document `everyharness check` + GitHub Action (`check` and `commit` recipes) + `npx everyharness@1 check`, and update doc ownership/index rows.
- `tests/manifest.test.ts`, `tests/validate.test.ts`, `tests/generate.test.ts`, `tests/check.test.ts`, `tests/cli.test.ts`, `tests/action.test.ts` — create/modify tests.

---

### Task 1: Realpath Symlink Containment & Manifest Output-Namespace Guards

**Files:**
- Modify: `src/fileset.ts` (`assertContainedPath`, `writeFileSet`)
- Modify: `src/manifest.ts` (`buildManifest`, `isAllowedOutputPath`, `saveManifest`, `checkDrift`)
- Modify: `src/generate.ts` (export `isSourcePath`, filter untrusted `prior.files`)
- Modify: `src/validate.ts` (validate `manifest.files` entries before `checkDrift`)
- Test: `tests/manifest.test.ts`, `tests/validate.test.ts`, `tests/generate.test.ts`

**Interfaces:**
- Produces:
  - `src/fileset.ts`: `export function assertContainedPath(root: string, relPath: string): string` (returns resolved absolute path; throws `ConfigError` if `relPath` is empty/absolute, lexically escapes `resolve(root)`, has a nearest-existing-ancestor whose `realpathSync` escapes `realpathSync(resolve(root))`, or already exists as a symlink via `lstatSync(abs).isSymbolicLink()`).
  - `src/manifest.ts`:
    - `export function buildManifest(files: FileSet, toolVersion: string): GenerationManifest`
    - `export function isAllowedOutputPath(relPath: string): boolean`
  - `src/generate.ts`:
    - `export function isSourcePath(path: string, config: EveryharnessConfig): boolean`

- [ ] **Step 1: Write failing containment and output-namespace tests**

Add tests across `tests/manifest.test.ts`, `tests/validate.test.ts`, and `tests/generate.test.ts`:
```ts
// tests/manifest.test.ts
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
    'everyharness.yaml', 'src/index.ts', 'README.md', '.everyharness/manifest.json',
    'commands/hello.md', 'commands/nested/hello.toml', 'skills/a/SKILL.md', '.git/config',
  ]) expect(isAllowedOutputPath(bad)).toBe(false)
})

// tests/validate.test.ts
it('throws ConfigError when manifest.json claims ownership of an arbitrary repo file or source path', () => {
  const dir = generatedFixture()
  const mp = join(dir, '.everyharness/manifest.json')
  const m = JSON.parse(readFileSync(mp, 'utf8'))
  m.files['src/index.ts'] = { sha256: '0'.repeat(64) }
  writeFileSync(mp, JSON.stringify(m))
  expect(() => validate(dir)).toThrow(ConfigError)
})

// tests/generate.test.ts (Review Focus #5)
it('does not prune or adopt source mcp.json when components.mcp is mcp.json and manifest is forged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eh-gen-forged-mcp-'))
  writeFileSync(join(dir, 'everyharness.yaml'),
    'name: forged-mcp\nversion: 1.0.0\ndescription: test\ncomponents:\n  mcp: mcp.json\nbootstrap: none\n')
  const mcpContent = JSON.stringify({ mcpServers: { demo: { command: 'node' } } })
  writeFileSync(join(dir, 'mcp.json'), mcpContent)
  generate(dir)
  const mp = join(dir, MANIFEST_PATH)
  const m = JSON.parse(readFileSync(mp, 'utf8'))
  m.files['mcp.json'] = { sha256: createHash('sha256').update(mcpContent).digest('hex') }
  writeFileSync(mp, JSON.stringify(m))

  const res = generate(dir)
  expect(existsSync(join(dir, 'mcp.json'))).toBe(true)
  expect(res.pruned).not.toContain('mcp.json')
  expect(res.warnings.join('\n')).toMatch(/ignoring manifest entry.*mcp\.json/)
})
```

- [ ] **Step 2: Run Vitest to verify the new tests fail**

Run: `npx vitest run tests/manifest.test.ts tests/validate.test.ts tests/generate.test.ts`
Expected: FAIL (`isAllowedOutputPath` not exported; symlink and forged-manifest assertions fail).

- [ ] **Step 3: Implement `assertContainedPath`, `isAllowedOutputPath`, `buildManifest`, and manifest entry guards**

1. In `src/fileset.ts`: implement `assertContainedPath(root, relPath)` walking up `dirname` until `existsSync(cur)` to compare `realpathSync(cur)` against `realpathSync(resolve(root))`, and checking `existsSync(abs) && lstatSync(abs).isSymbolicLink()`; use it in `writeFileSet` before writing any file.
2. In `src/manifest.ts`: extract `buildManifest(files, toolVersion)` from `saveManifest`, add `isAllowedOutputPath(relPath)` matching the exact spec prefixes/files/`/^commands\/[^/]+\.toml$/` (rejecting backslashes, `..`, leading `/`), and call `assertContainedPath(root, path)` inside `checkDrift` before reading/statting `filePath`.
3. In `src/generate.ts`: export `isSourcePath`. Build a filtered `trustedPriorFiles: Record<string, ManifestEntry>` when `prior` exists: for each `[path, entry]` in `prior.files`, reject (pushing a `warnings` message `ignoring manifest entry with unsafe or disallowed path ${path}` and omitting from `trustedPriorFiles`) if `assertContainedPath` throws, `isSourcePath(path, model.config)` is true, or (`adapterList === adapters && !isAllowedOutputPath(path)`). Use `trustedPriorFiles` (instead of raw `prior.files`) in the stray-`mcp.json` check, conflict check, and prune loop.
4. In `src/validate.ts`: after `const config = loadConfig(root)`, load the manifest via `loadManifest(root)` (if present; `checkDrift` still throws its existing missing-manifest `ConfigError` when absent) and verify every `path` in `manifest.files` passes `assertContainedPath(root, path)`, `!isSourcePath(path, config)`, and `isAllowedOutputPath(path)`, throwing `ConfigError` naming the offending manifest entry on failure.

- [ ] **Step 4: Run tests to verify all pass**

Run: `npx vitest run tests/manifest.test.ts tests/validate.test.ts tests/generate.test.ts`
Expected: PASS (including existing `ignores manifest entries with unsafe paths and warns`).

- [ ] **Step 5: Commit**

```bash
git add src/fileset.ts src/manifest.ts src/generate.ts src/validate.ts tests/manifest.test.ts tests/validate.test.ts tests/generate.test.ts
git commit -m "fix: enforce realpath symlink containment and manifest output-namespace bounds"
```

---

### Task 2: In-Memory `generate --check`, Umbrella `everyharness check`, and `1.1.0` Bump

**Files:**
- Modify: `src/docs-emit.ts` (`injectReadme` `{ dryRun?: boolean }`)
- Modify: `src/generate.ts` (`checkGenerate`, `CheckGenerateResult`, `TOOL_VERSION = '1.1.0'`)
- Create: `src/check.ts` (`runCheck`, `FullCheckResult`)
- Modify: `src/cli.ts` (`generate --check`, `check` command)
- Modify: `package.json`, `package-lock.json` (`version: "1.1.0"`)
- Create: `tests/check.test.ts`
- Modify: `tests/generate.test.ts`, `tests/cli.test.ts`

**Interfaces:**
- Consumes: `assertContainedPath` (`src/fileset.ts`), `buildManifest` / `isAllowedOutputPath` / `loadManifest` / `sha256` (`src/manifest.ts`), `validate` (`src/validate.ts`), `bumpCheck` (`src/bump.ts`).
- Produces:
  - `src/docs-emit.ts`: `export function injectReadme(root: string, model: PluginModel, activeAdapters: HarnessAdapter[], opts?: { dryRun?: boolean }): { injected: boolean; warning?: string }`
  - `src/generate.ts`:
    ```ts
    export interface CheckGenerateResult {
      fresh: boolean
      missingManifest: boolean
      added: string[]
      modified: string[]
      pruned: string[]
      manifestMismatch: boolean
      readmeOutdated: boolean
      warnings: string[]
    }
    export function checkGenerate(
      root: string,
      adapterList?: HarnessAdapter[],
      opts?: { checkExecBit?: boolean },
    ): CheckGenerateResult
    ```
  - `src/check.ts`:
    ```ts
    export interface FullCheckResult {
      ok: boolean
      exitCode: 0 | 2 | 3
      validate: ValidateResult
      bump: CheckResult
      generate: CheckGenerateResult
    }
    export function runCheck(root: string): FullCheckResult
    ```
  - CLI surface (`src/cli.ts`):
    - `everyharness generate [--dir <path>] [--force] [--check]` (`--check` and `--force` together throw `ConfigError` -> `exit 1`; `--check` exits `0` when `fresh` ("generate --check: fresh"), `3` when stale, `1` on `ConfigError`).
    - `everyharness check [--dir <path>]` (exits `0` "check: clean", `3` on drift/version/stale, `2` on schema-only errors, `1` on `ConfigError`).

- [ ] **Step 1: Write failing tests for `checkGenerate`, `runCheck`, CLI `generate --check` / `check`, and `1.1.0`**

Add unit tests in `tests/generate.test.ts` and `tests/check.test.ts`, plus CLI process tests in `tests/cli.test.ts`:
```ts
// tests/generate.test.ts
describe('checkGenerate', () => {
  it('returns fresh: true on a freshly generated fixture and writes nothing', () => {
    const dir = freshFixture()
    generate(dir)
    expect(checkGenerate(dir)).toMatchObject({ fresh: true, added: [], modified: [], pruned: [], manifestMismatch: false, readmeOutdated: false })
  })

  it('ignores a tool-version-only stamp difference when all entries and files match', () => {
    const dir = freshFixture()
    generate(dir)
    const mp = join(dir, MANIFEST_PATH)
    const m = JSON.parse(readFileSync(mp, 'utf8'))
    m.tool = 'everyharness@1.0.0'
    writeFileSync(mp, JSON.stringify(m, null, 2) + '\n')
    expect(checkGenerate(dir).fresh).toBe(true)
  })

  it('detects an omitted manifest entry even when the file bytes on disk are identical', () => {
    const dir = freshFixture()
    generate(dir)
    const mp = join(dir, MANIFEST_PATH)
    const m = JSON.parse(readFileSync(mp, 'utf8'))
    delete m.files['GEMINI.md']
    writeFileSync(mp, JSON.stringify(m, null, 2) + '\n')
    const res = checkGenerate(dir)
    expect(res.fresh).toBe(false)
    expect(res.manifestMismatch).toBe(true)
  })

  it('detects un-regenerated everyharness.yaml or SKILL.md edits and README marker staleness without mutating disk', () => {
    const dir = freshFixture()
    generate(dir)
    const yamlPath = join(dir, 'everyharness.yaml')
    writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('harnesses:\n', 'harnesses:\n  exclude: [gemini]\n'))
    const beforeManifest = readFileSync(join(dir, MANIFEST_PATH), 'utf8')
    const res = checkGenerate(dir)
    expect(res.fresh).toBe(false)
    expect(res.pruned).toContain('GEMINI.md')
    expect(res.readmeOutdated).toBe(true)
    expect(readFileSync(join(dir, MANIFEST_PATH), 'utf8')).toBe(beforeManifest)
  })

  it('throws ConfigError when an unowned conflicting file exists on disk', () => {
    const dir = freshFixture()
    writeFileSync(join(dir, 'GEMINI.md'), 'hand-written\n')
    expect(() => checkGenerate(dir)).toThrow(ConfigError)
  })
})

// tests/check.test.ts — verify exitCode precedence: 3 beats 2 when both schema error and stale/drift exist; 2 when only schema error exists; 0 when all clean.
// tests/cli.test.ts — spawn built dist/cli.js for `generate --check` (0 fresh, 3 stale, 1 with --force) and `check` (0 clean, 3 on stale config edit that `validate` alone missed, 3 on release.json version mismatch).
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/generate.test.ts tests/check.test.ts tests/cli.test.ts`
Expected: FAIL (`checkGenerate` and `src/check.ts` missing).

- [ ] **Step 3: Implement `injectReadme` `dryRun`, `checkGenerate`, `runCheck`, CLI commands, and `1.1.0` version bump**

1. `src/docs-emit.ts`: add `opts: { dryRun?: boolean } = {}` to `injectReadme`; when `opts.dryRun` is true, return `{ injected: true }` before `writeFileSync`.
2. `src/generate.ts`:
   - Set `export const TOOL_VERSION = '1.1.0'`.
   - Extract shared helper `computeGeneration(root, adapterList)` returning `{ model, active, files, warnings }` so `generate()` and `checkGenerate()` never diverge.
   - Implement `checkGenerate`: load `prior = loadManifest(root)` (do *not* swallow `ConfigError` on corrupt JSON); if `prior` exists, validate every path in `prior.files` (`assertContainedPath`, `!isSourcePath`, and `isAllowedOutputPath` when `adapterList === adapters`, throwing `ConfigError` on failure); run the same unowned-file conflict check as `generate()` (throwing `ConfigError` with the `package.json` note when `conflicts.length > 0`); compare `prior` against `expected = buildManifest(files, TOOL_VERSION)` (`prior?.schema === expected.schema` and deep-equal `files` entries), check every file in `files` on disk (`assertContainedPath`, `existsSync`, `sha256`, and POSIX exec bit), and check `injectReadme(root, model, active, { dryRun: true }).injected`.
3. `src/check.ts`: implement `runCheck(root)` calling `validate(root)`, `bumpCheck(root)`, and `checkGenerate(root)`. Compute `hasDriftOrStale = !v.drift.clean || b.drift || !g.fresh`; `exitCode = hasDriftOrStale ? 3 : v.schemaErrors.length > 0 ? 2 : 0`.
4. `src/cli.ts`: add `--check` to `generate` (reject `--check` + `--force` with `ConfigError`; print stale details to `stderr` and `process.exit(3)` when `!fresh`, else `console.log('generate --check: fresh')`) and add `check` command (`--dir <path>`, printing drift, `bump --check` mismatches, `generate --check` stale paths, and schema errors to `stderr`, exiting `result.exitCode` or printing `'check: clean'`).
5. Update `"version": "1.1.0"` in `package.json` and top-level `version` + `packages[""].version` in `package-lock.json`.

- [ ] **Step 4: Run full build and test suite**

Run: `npm run build && npm test`
Expected: PASS (including `tests/smoke.test.ts` verifying `TOOL_VERSION === '1.1.0'` and `tests/cli.test.ts` rebuilding `dist/cli.js` via `global-setup.ts`).

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json src/docs-emit.ts src/generate.ts src/check.ts src/cli.ts tests/generate.test.ts tests/check.test.ts tests/cli.test.ts
git commit -m "feat: add generate --check and umbrella check command for 1.1.0"
```

---

### Task 3: GitHub Action Metadata, Version Resolver, Diagnostics, and `mode: check`

**Files:**
- Create: `action.yml`
- Create: `action/lib.mjs`
- Create: `action/run.mjs`
- Create: `tests/action.test.ts`

**Interfaces:**
- Consumes: CLI `everyharness check --dir <workdir>` (`exit 0 | 1 | 2 | 3`) and `.everyharness/manifest.json` (`tool: "everyharness@<semver>"`).
- Produces:
  - `action.yml`: `runs: { using: 'node24', main: 'action/run.mjs' }`, inputs `mode` (`check`), `version` (`''`), `drift` (`fail`), `working-directory` (`.`), `commit-message` (`chore: regenerate everyharness files`), outputs `changed`, `committed`, `commit-sha`, `resolved-version`.
  - `action/lib.mjs`:
    - `export function parseSemver(raw)` / `export function compareSemver(a, b)` (returns `-1 | 0 | 1` per SemVer 2.0, including numeric identifiers and prerelease precedence where `1.1.0-rc.1 < 1.1.0`).
    - `export function escapeWorkflowData(s)` / `export function escapeWorkflowProperty(s)` / `export function formatErrorAnnotation({ file, title, message })`
    - `export function resolveCli(opts)` (`{ versionInput, workdir, actionRoot, tempRoot, env } -> { cliPath, cliVersion, resolvedVersionLabel }`)
    - `export async function runAction(opts)` (`{ env, platform, actionRoot, stdout, stderr } -> { exitCode, outputs }`)

- [ ] **Step 1: Write failing unit & integration tests in `tests/action.test.ts` for helpers, version resolution, and `mode: check`**

Cover:
```ts
// 1. Review Focus #3: compareSemver('1.10.0', '1.2.0') === 1; compareSemver('1.1.0-rc.1', '1.1.0') === -1; compareSemver('1.2.0-alpha.1', '1.1.0') === 1.
// 2. Review Focus #4: formatErrorAnnotation escapes '%', '\r', '\n' in message and '%', '\r', '\n', ':', ',' in file/title properties; annotation emission caps at 10 ::error lines when >10 files are stale.
// 3. win32 fail-fast: runAction({ platform: 'win32', ... }) returns exitCode 1, writes changed=false/committed=false/commit-sha=/resolved-version= to GITHUB_OUTPUT, emits ::error mentioning ubuntu-latest.
// 4. Invalid inputs: mode='bogus', drift='overwrite' with mode='check', working-directory='../outside', missing npm on PATH -> exitCode 1 with outputs written.
// 5. Offline npm shim tests (prepend a temp bin/npm script to PATH in test env):
//    - default version='' installs everyharness@1.1.0 with --ignore-scripts;
//    - default version='' falls back to source build ONLY when top-level everyharness@<pkgVer> returns E404, and does NOT fall back on E500 / network error;
//    - version='1.0.0' or manifest with 'everyharness@1.0.0' or 'everyharness@1.1.0-rc.1' exits 1 (< 1.1.0 floor);
//    - version='manifest' rejects mutable 'everyharness@latest' in manifest.json;
//    - SemVer no-downgrade guard: manifest with 'everyharness@1.2.0-alpha.1' exits 1 when resolved CLI is 1.1.0.
// 6. mode='check' with version='source' (or pre-staged fake npm package pointing at built dist/cli.js):
//    - clean generated kitchen-sink repo -> exitCode 0, changed='false', committed='false', summary written;
//    - un-regenerated everyharness.yaml edit -> exitCode 3, changed='true', committed='false', workdir left completely untouched, ::error names `npx everyharness@1.1.0 generate`.
```

- [ ] **Step 2: Run Vitest on `tests/action.test.ts` to verify failure**

Run: `npx vitest run tests/action.test.ts`
Expected: FAIL (`action/lib.mjs` does not exist).

- [ ] **Step 3: Implement `action.yml`, `action/lib.mjs` (`mode: check` + resolver + helpers), and `action/run.mjs`**

1. Create `action.yml` with exact spec metadata, inputs, outputs, and `runs: { using: 'node24', main: 'action/run.mjs' }`.
2. Create `action/lib.mjs` using only Node built-ins:
   - Locate default `actionRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')`.
   - Always write outputs (`changed`, `committed`, `commit-sha`, `resolved-version`) in a `finally` block whenever `env.GITHUB_OUTPUT` is set.
   - Implement strict SemVer 2.0 parsing/comparison, workflow command escaping, `<= 10` annotation cap, `< 1 MiB` `$GITHUB_STEP_SUMMARY` writer, `win32` check, `working-directory` containment inside `realpathSync(workspace)`, `npm --version` preflight, CLI resolution (`''`, `manifest`, `source`, `<explicit>`) with `--ignore-scripts --no-audit --no-fund` and `>= 1.1.0` floor, SemVer no-downgrade guard against `<workdir>/.everyharness/manifest.json`, and `mode: check` execution via `spawnSync(process.execPath, [cliPath, 'check', '--dir', workdir])`.
   - For `E404`/`ETARGET` detection on default `version: ''`: pass `--json` (or inspect `npm` stderr/JSON error `code === 'E404' || code === 'ETARGET'` specifically naming `everyharness@`) so registry 5xx / network errors never silently fall back.
3. Create `action/run.mjs`: invoke `runAction()` when executed as main and set `process.exitCode = result.exitCode`.

- [ ] **Step 4: Run `tests/action.test.ts` to verify all tests pass**

Run: `npx vitest run tests/action.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add action.yml action/lib.mjs action/run.mjs tests/action.test.ts
git commit -m "feat: add Node 24 GitHub Action core, version resolver, and check mode"
```

---

### Task 4: GitHub Action `mode: commit`

**Files:**
- Modify: `action/lib.mjs` (add `mode: commit` execution flow)
- Modify: `tests/action.test.ts` (add git/remote integration tests for `mode: commit`)

**Interfaces:**
- Consumes: `resolveCli`, `runCheckMode`, `formatErrorAnnotation`, `writeOutputs`, `writeSummary` in `action/lib.mjs`; CLI `validate`, `generate --check`, `bump --check`, `generate`, and `check` subcommands.
- Produces: complete `mode: commit` support in `runAction()` (`action/lib.mjs`), setting `committed='true'` and `commit-sha='<40-hex>'` on successful push.

- [ ] **Step 1: Write failing `mode: commit` git integration tests in `tests/action.test.ts`**

Use real temporary `git init --bare` remotes + cloned working repos in `tests/action.test.ts`:
```ts
// 1. Happy path + second-run idempotence: edit everyharness.yaml on branch 'feat/x', run mode='commit' -> exitCode 0, changed='true', committed='true', commit-sha matches remote 'refs/heads/feat/x', author is 'github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>'; immediate second run on the resulting checkout -> exitCode 0, changed='false', committed='false', no new commit.
// 2. Pruning commit body: exclude 'gemini' in everyharness.yaml -> commit succeeds, remote no longer has GEMINI.md, commit message body lists pruned paths (`GEMINI.md`, `gemini-extension.json`, `docs/install/gemini.md`, `commands/ks-hello.toml`).
// 3. Review Focus #1 & #2 (monorepo subdirectory `./packages/my-plugin/` + sibling untracked `packages/other/build.log`): commit succeeds, stages only `packages/my-plugin/...` paths, verifies `100755` mode on `packages/my-plugin/hooks/everyharness/session-start` and `run-hook.cmd`, and leaves `packages/other/build.log` untracked and uncommitted.
// 4. Pre-staged index & dirty workdir preconditions: (a) staging an unrelated file anywhere in repo (`git add unrelated.txt`) -> exitCode 1, committed='false', remote unchanged; (b) untracked file inside `<workdir>` (`packages/my-plugin/stray.txt`) -> exitCode 1, committed='false'.
// 5. Event guards & fallbacks:
//    - `GITHUB_EVENT_NAME='pull_request_target'` -> exitCode 1;
//    - fork `pull_request` (`head.repo.full_name !== GITHUB_REPOSITORY`) and `merge_group` -> falls back to check (exitCode 3 when stale, committed='false', emits ::notice::);
//    - detached HEAD -> exitCode 1;
//    - branch mismatch (`GITHUB_EVENT_NAME='push'`, `GITHUB_REF='refs/heads/other'` while checked out on `feat/x`) -> exitCode 1 naming both branches.
// 6. Drift guard & recovery: hand-edit `.claude-plugin/plugin.json` -> `drift: 'fail'` exits 3 without overwriting; `drift: 'overwrite'` regenerates, commits, and pushes (`exitCode 0`, `committed='true'`), while an unowned conflicting file still fails `exitCode 1` (never `--force`).
// 7. Leased push safety: advance OR rewind the bare remote's `refs/heads/feat/x` mid-run (or simulate via pre-push hook / remote update before push) -> `--force-with-lease` rejects push, `exitCode 1`, `committed='false'`, `commit-sha=''`.
```

- [ ] **Step 2: Run `tests/action.test.ts` to verify the new `mode: commit` tests fail**

Run: `npx vitest run tests/action.test.ts`
Expected: FAIL (`mode: commit` not implemented yet).

- [ ] **Step 3: Implement `mode: commit` in `action/lib.mjs`**

Follow Spec §5 step-by-step:
1. Event routing: refuse `pull_request_target` (`exit 1`); detect `merge_group` or fork `pull_request` via `GITHUB_EVENT_PATH` JSON and delegate to `mode: check` after emitting `::notice::`.
2. Git root & branch preconditions: discover `gitRoot = git rev-parse --show-toplevel` (realpath-normalized), compute `workdirRelToGit` (POSIX slashes, `''` at repo root) helper `toGitPath(pluginRelPath)` joining `workdirRelToGit` + `pluginRelPath`; verify `branch = git symbolic-ref --quiet --short HEAD` (exit `1` if detached); verify event branch binding (`GITHUB_REF === refs/heads/${branch}` on `push`, `GITHUB_HEAD_REF === branch` on `pull_request`); verify `git diff --cached --quiet` (repo-wide empty index) and empty `git status --porcelain --untracked-files=all -- <workdir>`; capture `headSha = git rev-parse HEAD`.
3. Pre-generate guard when `<workdir>/.everyharness/manifest.json` exists: run `validate`; exit `1` on `1`; on `3`, exit `3` if `drift === 'fail'` or emit `::notice::` if `drift === 'overwrite'`; on `0`, run `generate --check` (if `0`, run `bump --check` and return its status with no writes). Capture trusted `priorPaths` (intersected with new manifest or verified non-symlink in-namespace paths) and pre-generate `README.md` content.
4. Run `generate --dir <workdir>` (never `--force`), then `check --dir <workdir>` (aborting before staging if non-zero).
5. Compute `allowedCommitPaths` as git-root-relative POSIX paths (`toGitPath('.everyharness/manifest.json')`, `priorPaths` that were pruned, `Object.keys(newManifest.files)`, and `README.md` only if its content changed). Stage `git add -A -- <allowedCommitPaths>`. If `git diff --cached --quiet` exits `0`, return `changed='false'`, `committed='false'`, `exitCode: 0`.
6. Commit using `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL` env vars (appending `\n\nPruned stale files:\n- ...` when files were deleted).
7. Assert `git rev-parse HEAD^ === headSha`, every path in `git diff-tree --no-commit-id --name-only -r HEAD` is in `allowedCommitPaths`, and every `executable: true` entry in `newManifest.files` has mode `100755` in `git ls-tree -r HEAD`.
8. Push `git push --force-with-lease=refs/heads/${branch}:${headSha} origin HEAD:refs/heads/${branch}`; on failure emit `::error::` mentioning concurrent branch updates and `actions/checkout` credentials/branch protection and exit `1`. On success set `changed='true'`, `committed='true'`, `commit-sha=git rev-parse HEAD`.

- [ ] **Step 4: Run full test suite to verify `mode: commit` passes**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add action/lib.mjs tests/action.test.ts
git commit -m "feat: implement mode: commit with clean-tree preconditions and leased push"
```

---

### Task 5: CI Dogfood Matrix, Monotonic `v1` Release Tagging, and Documentation

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `.github/workflows/release.yml`
- Modify: `README.md`
- Modify: `docs/INDEX.md`
- Modify: `tests/action.test.ts` (add unit test for monotonic major-tag comparator / script logic if extracted, or workflow YAML invariants in `tests/smoke.test.ts`)

**Interfaces:**
- Consumes: `action.yml` (`version: source`, outputs `changed`, `committed`, `resolved-version`), `everyharness check` / `everyharness generate --check` CLI `1.1.0`.
- Produces: cross-OS CI verification (`ubuntu-latest`, `macos-latest`), monotonic `v1` tag updates on `v*.*.*` stable releases, and adopter CI documentation.

- [ ] **Step 1: Write workflow/doc invariant assertions in `tests/smoke.test.ts`**

Add lightweight checks in `tests/smoke.test.ts`:
```ts
it('action.yml points to action/run.mjs on node24 with no nested uses', () => {
  const raw = readFileSync('action.yml', 'utf8')
  const parsed = parse(raw)
  expect(parsed.runs).toEqual({ using: 'node24', main: 'action/run.mjs' })
  expect(Object.keys(parsed.inputs).sort()).toEqual(['commit-message', 'drift', 'mode', 'version', 'working-directory'])
  expect(Object.keys(parsed.outputs).sort()).toEqual(['changed', 'commit-sha', 'committed', 'resolved-version'])
})

it('release.yml triggers only on v*.*.* tags and defines a serialized major-tag job', () => {
  const parsed = parse(readFileSync('.github/workflows/release.yml', 'utf8'))
  expect(parsed.on.push.tags).toEqual(['v*.*.*'])
  expect(parsed.jobs['major-tag'].needs).toBe('publish')
  expect(parsed.jobs['major-tag'].concurrency.group).toBe('release-major-tag')
})
```

- [ ] **Step 2: Run `tests/smoke.test.ts` to verify it fails before workflow edits**

Run: `npx vitest run tests/smoke.test.ts`
Expected: FAIL (`release.yml` still has `tags: ["v*"]` and no `major-tag` job).

- [ ] **Step 3: Update `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `README.md`, and `docs/INDEX.md`**

1. `.github/workflows/ci.yml`: keep `test` job (bumping `actions/checkout@v6` / `actions/setup-node@v6` with `node-version: "24"` to match `release.yml`), and add `action-dogfood` job with `strategy.matrix.os: [ubuntu-latest, macos-latest]`:
   - Checks out repo, sets up Node 24 (`npm` on PATH), copies `fixtures/kitchen-sink` to `.worktrees/ks-dogfood` (inside `$GITHUB_WORKSPACE` so `working-directory` containment passes, and gitignored via `.worktrees/`), runs `npm ci && npm run build && node dist/cli.js generate --dir .worktrees/ks-dogfood`, then runs `id: eh`, `uses: ./` with `working-directory: .worktrees/ks-dogfood` and `version: source`, and asserts `steps.eh.outputs.changed == 'false'`, `steps.eh.outputs.committed == 'false'`, and `steps.eh.outputs.resolved-version == 'source@1.1.0'`.
2. `.github/workflows/release.yml`:
   - Change `on.push.tags` to `["v*.*.*"]`.
   - Add `major-tag` job (`runs-on: ubuntu-24.04`, `needs: publish`, `if: "!contains(github.ref_name, '-')"`, `permissions: { contents: write }`, `concurrency: { group: release-major-tag, cancel-in-progress: false }`):
     - `actions/checkout@v6` with `fetch-depth: 0`, fetch tags (`git fetch --tags --force origin`), guard `[ -f action.yml ]`, compute `MAJOR="v${VERSION%%.*}"`, use Node (`compareSemver` from `./action/lib.mjs`) against all existing `v${VERSION%%.*}.*.*` tags and the current `refs/tags/${MAJOR}` target's `package.json` version to verify `VERSION` is `>=` the highest published version in that major line (skipping with a notice if an older patch release was re-run!), then update and push `git tag -fa "$MAJOR" -m "Release $GITHUB_REF_NAME" "$GITHUB_SHA" && git push --force origin "refs/tags/$MAJOR"`.
3. `README.md`:
   - Update top `> [!NOTE]` to `**v1.1.0.**` noting `everyharness` is published on npm (`npx everyharness`), `everyharness check` catches config/schema/version/freshness drift in one command, and `uses: prime-radiant-inc/everyharness@v1` provides a zero-dependency GitHub Action.
   - Add `npx everyharness check` and `npx everyharness generate --check` to `## Usage`.
   - Add `## Continuous Integration` section documenting:
     - `mode: check` workflow (`on: { pull_request: {}, merge_group: {} }`, `permissions: { contents: read }`, pinning `@v1.1.0` / SHA + Dependabot vs `@v1`),
     - `mode: commit` workflow (`on: { push: { branches: ['**', '!main'] } }`, branch-keyed `concurrency`, `permissions: { contents: write }`, explaining prominently that `GITHUB_TOKEN` pushes do not trigger `push` workflows and leave `pull_request` runs awaiting approval unless a PAT or GitHub App token is passed to `actions/checkout`'s `token:` input, plus `drift: overwrite` for merge-conflict recovery),
     - Inputs (`mode`, `version`, `drift`, `working-directory`, `commit-message`) and outputs (`changed`, `committed`, `commit-sha`, `resolved-version`) table + Linux/macOS runner note,
     - Side-by-side plain CLI recipe (`npx everyharness@1 check`) for maintainers who avoid third-party GitHub Actions.
4. `docs/INDEX.md`: add `src/check.ts, action.yml, action/**` to `README.md`'s `Owns` column and add point-in-time rows for `docs/superpowers/specs/2026-12-10-github-action-design.md` and `docs/superpowers/plans/2026-12-10-github-action.md`.

- [ ] **Step 4: Run full build and test suite**

Run: `npm run build && npm test`
Expected: PASS across all test suites.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/ci.yml .github/workflows/release.yml README.md docs/INDEX.md tests/smoke.test.ts
git commit -m "ci,docs: add cross-OS Action dogfooding, monotonic v1 tag promotion, and CI docs"
```
