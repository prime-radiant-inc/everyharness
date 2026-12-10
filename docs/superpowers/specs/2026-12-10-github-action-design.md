# everyharness GitHub Action — Design

**Date:** 2026-12-10
**Status:** Approved (incorporating Committee PAR consensus)

## Intent and Why

Plugin repositories built with `everyharness` are typically Markdown components (`skills/`, `commands/`, `agents/`) plus `everyharness.yaml`, often with no local Node toolchain of their own. Maintainers want a drop-in GitHub Action (`uses: prime-radiant-inc/everyharness@v1`) so contributors and web-UI edits don't have to install Node and run `everyharness` locally just to keep 30+ generated harness files in sync—either gating pushes and PRs on drift (`mode: check`) or automatically regenerating and committing updated manifests (`mode: commit`).

Adding CI tooling also closes a gap in `everyharness validate` today: `validate` compares on-disk generated files against `.everyharness/manifest.json` from the *last* generation, which catches hand-edits to generated files (and stays green across minor CLI upgrades) but does **not** catch edits to `everyharness.yaml` or skills/commands where `generate` was never re-run. Adding an in-memory `everyharness generate --check` flag and an umbrella `everyharness check` subcommand (`validate` + `bump --check` + `generate --check`) in CLI `1.1.0` closes that gap once in core—keeping the Action thin and giving plain-`npx` users the exact same single-command CI gate (`npx everyharness@1 check`).

At the same time, supply-chain-conscious maintainers avoid opaque or dependency-heavy Actions. Our Action runs directly as a zero-dependency Node 24 JavaScript Action (`runs: { using: 'node24', main: 'action/run.mjs' }`) with **zero nested Actions**, supports deterministic version pinning (`manifest`, `<semver>`, and lockfile-verified `source`), and is documented right alongside the plain `npx everyharness@1 check` recipe in `README.md`.

## Goals, Non-Goals, and Anti-Goals

### Goals
- Ship CLI `1.1.0` with `everyharness generate --check`, an umbrella `everyharness check` subcommand, realpath symlink containment, and output-namespace bounds on manifest ownership/pruning.
- Ship a root `action.yml` in `prime-radiant-inc/everyharness` usable as `uses: prime-radiant-inc/everyharness@v1`, `@vX.Y.Z` (`>= v1.1.0`), or `@<commit-sha>`.
- Support `mode: check` (default, read-only CI gate) and `mode: commit` (opt-in regeneration and leased fast-forward push on Linux/macOS runners), plus `drift: overwrite | fail` (`overwrite` default in `mode: commit`; `fail` opt-in for blocking on hand-edited generated files).
- Support CLI resolution via `version` (CLI floor `>= 1.1.0`): default (the Action's `package.json` version from npm), explicit `<semver>` / range (`^1.1.0`, `~1.1.0`) / dist-tag, `manifest` (strict SemVer recorded in `.everyharness/manifest.json`), and `source` (`npm ci --ignore-scripts && npm run build` from the Action checkout), paired with a SemVer no-downgrade guard against `.everyharness/manifest.json`.
- Update `.github/workflows/release.yml` so semver tags (`v*.*.*`) publish to npm and stable releases monotonically fast-forward the major `v1` tag under a dedicated concurrency group using `--force-with-lease`.
- Document idiomatic `check` and `commit` workflows, `GITHUB_TOKEN` PR check behavior, and the plain CLI `--format github` / auto-regeneration recipes in `README.md` (and fix the stale "Not yet published to npm" top note).

### Non-Goals
- **Windows runners in v1:** Git-for-Windows `core.autocrlf=true` hash mismatches, dropped `100755` exec bits on `git add`, and `npm.cmd` spawning are out of scope for v1; any repo can run this job on `ubuntu-latest`. `action/run.mjs` exits `1` immediately on `win32` with guidance to use `ubuntu-latest` or `macos-latest`.
- **Container install tests (`everyharness test`):** pulling the ~15 GB `everyharness-container` image remains an explicit `npx everyharness test` workflow, not part of the Action.
- **Separate regeneration PRs (`mode: pr`), custom `token` inputs, API-signed commits, or built-in npm caching:** `mode: commit` reuses credentials persisted by `actions/checkout` (branches requiring signed commits will reject CLI `git push` commits; teams needing checks on bot commits pass a GitHub App token or PAT to `actions/checkout`'s `token:` input).
- **Scaffolding `.github/workflows/` in `everyharness init`**, **GitHub Marketplace manual UI release publishing**, or **editing `docs/BROCHURE.md` / `docs/index.html`** (governed by `superpowers-docs` stamp-SHA invariants).

### Anti-Goals
- **Zero nested `uses:` sub-actions:** no third-party actions and no nested `actions/setup-node` (runner action preparation fetches nested `uses:` before step `if:` evaluation and breaks strict org SHA-pinning policies).
- **Never silently clobber unowned user files:** in `mode: commit`, `drift` defaults to `'overwrite'` (regenerating over manifest-tracked files without passing `--force`), while `drift: fail` opts into aborting (`exit 3`) when pre-generate `validate` reports drift; neither setting ever overwrites unowned files such as a hand-authored `package.json`.
- **Never sweep unrelated staged or working-tree changes into a bot commit:** `mode: commit` requires an empty git index repo-wide and a clean `<workdir>` before writing, stages only CLI-reported written/pruned paths, and asserts the resulting commit's `diff-tree` path list and `100755` executable modes before pushing.
- **Never allow manifest claims to delete or overwrite arbitrary repo files:** manifest entries outside `everyharness`'s output namespace (or targeting source paths or symlinks escaping the plugin root) are rejected by `validate` / `generate --check` and ignored by `generate` pruning/conflict adoption.
- **Never recommend unsafe `pull_request_target` checkouts:** `mode: commit` refuses `pull_request_target` outright.

## Constraints

- Runtime: Node 24 Action (`runs: { using: 'node24', main: 'action/run.mjs' }`), requiring Actions runner `>= v2.327.1` on Linux or macOS, with `git` and `npm` available on `PATH`. `action/run.mjs` uses only Node built-ins (`node:fs`, `node:path`, `node:child_process`, `node:os`, `node:url`) and locates Action files via `import.meta.url` (`GITHUB_ACTION_PATH` is composite-only).
- Repository invariants: `dist/` stays gitignored; release tags (`vX.Y.Z`) remain commits on `main`; `package.json` and `TOOL_VERSION` (`src/generate.ts`) bump together to `1.1.0`.
- Minimum supported CLI version in the Action: `>= 1.1.0` (`v1.0.0` has no `action.yml` and lacks `generate --check` / `check`).

## Approaches Considered

1. **Composite `action.yml` building from source only (`npm ci && npm run build`)** — lockfile-verified and commit-exact, but downloads 104 `devDependencies` (`vitest`, `vite`, `esbuild`, `rollup`, `typescript`) on every user run (~6–10s vs ~1–2s for the 8 pure-JS runtime deps) and ties CLI version strictly to the Action git ref.
2. **Composite `action.yml` installing from npm only (with nested conditional `actions/setup-node`)** — fast, but nested `uses:` still triggers runner pre-fetching and org SHA-pinning rejections, and lacks lockfile-verified source builds for SHA-pinners and PR dogfooding.
3. **Reusable workflow (`workflow_call`)** — bundles `checkout`, but cannot compose inside an existing CI job and uses a non-standard `uses:` path.
4. **Chosen — Native `using: 'node24'` Action (`action/run.mjs`, zero dependencies, no committed bundle) + CLI `1.1.0` (`generate --check` / `check`) + hybrid `version` input (`npm` default with `manifest` / `<semver>` / `source`):** zero nested Actions, no Bash trampoline, fast 9-package npm installs for standard tags, lockfile-verified `version: source` for SHA-pinners and CI, and full CLI parity for `npx` users.

## Detailed Design

### 1. CLI `1.1.0` Additions (`src/`)

- **Realpath symlink containment & non-symlink file rule (`src/fileset.ts`, `src/generate.ts`, `src/manifest.ts`):**
  - Every generated write, drift check, and prune resolves `realRoot = realpathSync(resolve(root))` and verifies the target's nearest existing ancestor directory resolves inside `realRoot` (`realAncestor === realRoot || realAncestor.startsWith(realRoot + sep)`), and rejects any existing target path where `lstatSync(abs).isSymbolicLink()` is true (`ConfigError` in `writeFileSet` / `checkDrift`, skipped with warning in `generate` pruning).
- **Output-namespace bounds on manifest entries (`src/manifest.ts`, `src/generate.ts`, `src/validate.ts`):**
  - Define `isAllowedOutputPath(path: string): boolean` covering every path `everyharness`'s built-in adapters and docs stage can emit:
    - prefixes `.claude-plugin/`, `.cursor-plugin/`, `.codex-plugin/`, `.devin-plugin/`, `.kimi-plugin/`, `.hermes-plugin/`, `.muse-plugin/`, `.agents/plugins/`, `.opencode/`, `.pi/`, `hooks/everyharness/`, `docs/install/`,
    - exact files `docs/support-matrix.md`, `package.json`, `plugin.json`, `mcp.json`, `gemini-extension.json`, `GEMINI.md`,
    - single-level `commands/<name>.toml` (`/^commands\/[^/]+\.toml$/`).
  - `validate()` and `checkGenerate()` (when using the default `adapters` registry) throw `ConfigError` (`exit 1`) if `.everyharness/manifest.json` contains any path failing containment, matching `isSourcePath(path, config)`, or outside `isAllowedOutputPath(path)`.
  - `generate()` (when using default `adapters`) ignores and warns on any `prior.files` entry that fails containment, matches `isSourcePath(path, config)`, or falls outside `isAllowedOutputPath(path)`—never treating it as prior-owned in conflict checks and never pruning it from disk. (Custom `adapterList` calls in unit tests enforce containment and `!isSourcePath` without restricting synthetic test paths.)
- **`everyharness generate --check` (`checkGenerate(root, adapterList)` in `src/generate.ts`, `injectReadme(..., { dryRun })` in `src/docs-emit.ts`):**
  - Builds the model, runs active adapters + `emitDocs` in memory, checks for unowned file conflicts (throwing `ConfigError` -> `exit 1` if `generate` without `--force` would refuse to overwrite an existing file), checks `injectReadme(root, model, active, { dryRun: true })`, and loads `.everyharness/manifest.json` (validating manifest entries as above; corrupt manifest throws `ConfigError` -> `exit 1`).
  - Reports `fresh: true` (`exit 0`) **if and only if**:
    1. `.everyharness/manifest.json` exists, `prior.schema === 1`, and `prior.files` deep-equals the expected manifest's `files` map (exact path set, SHA-256 hashes, and `executable` flags—ignoring **only** top-level `tool`),
    2. Every expected file exists on disk as a non-symlink regular file with matching bytes and (on POSIX) matching executable bit,
    3. `readme.injected` is `false` (no pending `README.md` marker update).
  - Otherwise writes nothing and reports `fresh: false` with categorized stale paths (`missingManifest`, `added`, `modified`, `pruned`, `manifestRepaired`, `readmeOutdated`); CLI prints actionable lines and exits `3`.
- **Umbrella `everyharness check [--dir <path>] [--format <text|github>]` (`src/check.ts`, wired in `src/cli.ts`):**
  - Runs `validate(dir)`, `bumpCheck(dir)`, and `checkGenerate(dir)` (propagating any `ConfigError` immediately as `exit 1`).
  - Under `--format text` (default): prints warnings and errors to stderr, `check: clean` to stdout.
  - Under `--format github`: wraps stderr diagnostic lines in `::stop-commands::<32-hex>` ... `::<32-hex>::`, emits `<= 10` percent-escaped `::error file=...,title=...::...` annotations to stdout (1 per drift file, 1 per version mismatch, at most 1 collapsed `Stale generated files` annotation on `everyharness.yaml` when stale, and 1 per schema error), and formats thrown `ConfigError` as `::error title=Configuration error::...`.
  - Preserves exit-code precedence across all checks: `1` (config/conflict/manifest error) > `3` (drift, release-file version mismatch, or stale generation) > `2` (schema-only error) > `0` (`check: clean`).
  - Existing `validate` and `bump --check` commands keep their exact 1.0 semantics unchanged.
- **Version bump to `1.1.0`:** update `package.json`, `package-lock.json`, and `TOOL_VERSION` in `src/generate.ts` to `'1.1.0'`.

### 2. Action Interface (`action.yml`) & Runtime (`action/run.mjs`)

- **Metadata & Runtime:**
  - `name: everyharness`
  - `description: Validate or auto-regenerate multi-harness coding-agent plugin files from everyharness.yaml`
  - `branding: { icon: layers, color: blue }`
  - `runs: { using: 'node24', main: 'action/run.mjs' }`
- **Inputs** (read via `process.env['INPUT_<UPPER-NAME>']`, keeping hyphens such as `INPUT_WORKING-DIRECTORY`):
  - `mode`: `'check'` (default) | `'commit'`.
  - `version`: `''` (default) | `'manifest'` | `'source'` | `<npm semver, range, or dist-tag>` (must resolve to `>= 1.1.0`).
  - `drift`: `''` (default; resolves to `'overwrite'` in `mode: commit` and `'fail'` in `mode: check`) | `'overwrite'` | `'fail'` (in `mode: check`, `'overwrite'` is rejected with `exit 1` so users don't misconfigure a check expecting writes).
  - `working-directory`: `'.'` (default) — relative to `$GITHUB_WORKSPACE`, resolved and verified to stay within the repository root.
  - `commit-message`: `'chore: regenerate everyharness files'` (default).
- **Outputs** (always written to `$GITHUB_OUTPUT` on every exit path once `action/run.mjs` starts):
  - `changed`: `'true'` | `'false'` (`'false'` when an early config/install error prevented comparison).
  - `committed`: `'true'` | `'false'` (`'true'` only after `git push` succeeds).
  - `commit-sha`: pushed 40-char commit SHA when `committed === 'true'`, else `''`.
  - `resolved-version`: resolved CLI semver (e.g. `'1.1.0'`) or `'source@<pkgVersion>'`, else `''` if resolution failed.
- **Platform & `npm` preflight:**
  - On `process.platform === 'win32'`, write default outputs, emit an escaped `::error::everyharness GitHub Action v1 supports Linux and macOS runners only; run this job on ubuntu-latest or macos-latest`, and exit `1`.
  - Verify `npm --version` succeeds on `PATH` before any npm install or `source` build; if missing, exit `1` instructing the caller to add `actions/setup-node` before this step.

### 3. CLI Version Resolution & No-Downgrade Guard (`action/run.mjs`)

Let `actionRoot` be `resolve(dirname(fileURLToPath(import.meta.url)), '..')` and `actionPkgVersion` be `version` from `${actionRoot}/package.json`.

- **`version: 'source'`**:
  - Copy `package.json`, `package-lock.json`, `tsconfig.json`, `src/`, `schemas/`, and `checks/` into a fresh `mkdtempSync` directory under `$RUNNER_TEMP` (or `os.tmpdir()`), run `npm ci --ignore-scripts --no-audit --no-fund` with `NODE_ENV=development` (`npm_config_omit=''`, `npm_config_production='false'`) followed by `npm run build`, and invoke the built `dist/cli.js` via `process.execPath`. Sets `resolved-version` to `source@${actionPkgVersion}`.
- **`version: 'manifest'`**:
  - Read `<workdir>/.everyharness/manifest.json` and require `"tool"` to match strict SemVer `/^everyharness@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/` (rejecting mutable dist-tags like `latest`).
  - If `<ver> < 1.1.0` by SemVer precedence, exit `1` with migration instructions (`npx everyharness@^1.1.0 generate`).
  - Install `everyharness@<ver>` via `npm install --no-save --ignore-scripts --no-audit --no-fund --prefix <temp-prefix> "everyharness@<ver>"`.
- **`version: ''` (default)**:
  - Install `everyharness@${actionPkgVersion}` directly from npm (no implicit `dist/cli.js` probe and no silent fallback to `source`; CI tests `version: source` explicitly). Note in docs that default `version` installs the published npm release matching the Action ref's `package.json`; commit-SHA pinners wanting lockfile-verified source builds set `version: source`.
- **`version: '<explicit>'`**:
  - Validate `<explicit>` against `/^[a-zA-Z0-9^~][a-zA-Z0-9._^~-]*$/` (without `..`), install `everyharness@<explicit>` with `--ignore-scripts`, read the installed `node_modules/everyharness/package.json` version, and reject (`exit 1`) if `< 1.1.0`.
- **SemVer no-downgrade guard (both modes):**
  - After resolving the CLI's actual SemVer `cliVer`: if `<workdir>/.everyharness/manifest.json` exists with a valid SemVer `"tool": "everyharness@<manifestVer>"` and `manifestVer > cliVer` by SemVer precedence (including prerelease rules), exit `1` immediately with `"manifest was generated by everyharness@<manifestVer>, which is newer than resolved CLI <cliVer> — bump the Action/version or regenerate explicitly"`.

### 4. `mode: check` Execution Flow

1. Invoke `node <cliPath> check --dir <workdir>` (wrapping raw CLI `stdout`/`stderr` passthrough in `::stop-commands::<32-hex>` ... `::<32-hex>::` with `16 MiB` `maxBuffer`).
2. On `exit 0`: set `changed=false`, `committed=false`, `commit-sha=''`, write a concise clean `$GITHUB_STEP_SUMMARY`, and exit `0`.
3. On non-zero exit (`1`, `2`, or `3`):
   - Set `changed=true` when drift or stale generation (`exit 3`) was reported, else `'false'`.
   - Emit **bounded, escaped** `::error` workflow commands (at most 10 annotations per GitHub's step cap, escaping `%`, `\r`, `\n`, and property `:`, `,`—collapsing all `stale:` lines into at most 1 `Stale generated files` annotation on `everyharness.yaml` naming `npx everyharness@<cliVer> generate` so `drift:`, `version:`, and trailing `schema:` errors are never crowded out).
   - Write non-warning diagnostics first and any `warning:` lines in a collapsed `<details><summary>Warnings (N)</summary>` block below (bounded under 1 MiB) to `$GITHUB_STEP_SUMMARY`, and exit with the CLI's exit code. (Unexpected outer `catch` errors also write a failure Job Summary alongside their `::error` annotation.)

### 5. `mode: commit` Execution Flow

1. **Event routing & read-only fallbacks:**
   - If `GITHUB_EVENT_NAME === 'pull_request_target'`, exit `1` refusing unsafe execution.
   - If `GITHUB_EVENT_NAME === 'merge_group'`, or `GITHUB_EVENT_NAME === 'pull_request'` with missing `GITHUB_EVENT_PATH` or `event.pull_request?.head?.repo?.full_name !== process.env.GITHUB_REPOSITORY` (fork PR): emit `::notice::Read-only event context; falling back to check mode` and run `mode: check` (`committed=false`).
   - Require `GITHUB_EVENT_NAME` to be one of `'push'`, `'pull_request'`, or `'workflow_dispatch'`, exiting `1` with an actionable error and summary on any other event.
2. **Attached-branch, event-binding, and clean-tree preconditions (before any write):**
   - Resolve `branch = git symbolic-ref --quiet --short HEAD`. If detached (`exit != 0`), exit `1` explaining `mode: commit` requires an attached branch checkout (recommend triggering `mode: commit` on `push` to writable branches, or passing `ref: ${{ github.head_ref }}` only on same-repo workflows).
   - **Event branch binding:** on `push` or `workflow_dispatch`, verify `refs/heads/${branch} === process.env.GITHUB_REF`; on same-repo `pull_request`, verify `branch === process.env.GITHUB_HEAD_REF`. On mismatch, exit `1` naming both branches.
   - **Clean index & clean `<workdir>` precondition:** verify `git diff --cached --quiet` (nothing pre-staged anywhere in the repository) and `git --literal-pathspecs status --porcelain --untracked-files=all -- <workdir>` is empty. If dirty, exit `1` listing the dirty/staged paths so pre-staged files or mixed `README.md` edits can never ride along into the bot commit.
   - Record `headSha = git rev-parse HEAD`.
3. **Pre-generation drift & freshness check:**
   - If `<workdir>/.everyharness/manifest.json` exists:
     - Run `everyharness validate --dir <workdir>`.
     - On `exit 1` (config/manifest error): exit `1`.
     - On `exit 3` (hand-edit / merge-conflict drift): if `drift === 'fail'`, emit `::error` + summary (mentioning `drift: overwrite` and `npx everyharness@<cliVer> generate [--dir <workdirRel>]`) and exit `3`; if `drift === 'overwrite'` (default in `mode: commit`), emit `::notice::Overwriting drifted generated files (drift: overwrite)` and continue.
     - On `exit 2` (schema error with no drift): continue so regeneration with the current CLI can repair outdated schema output before post-generate validation gates the commit.
     - Run `everyharness generate --check --dir <workdir>` (only when `validate` exited `0`): if `generate --check` exits `0`, also run `everyharness bump --check --dir <workdir>` (propagating `exit 3` if `release.files` disagree), otherwise set `changed=false`, `committed=false`, and exit `0` without touching disk!
4. **Regenerate and post-verify:**
   - Capture `priorPaths` from `<workdir>/.everyharness/manifest.json` (if present and valid) and pre-generate `README.md` content (if present).
   - Run `everyharness generate --dir <workdir>` (never `--force`, so unowned file collisions still fail safely with `exit 1`).
   - Run `everyharness check --dir <workdir>` (`validate` + `bump --check` + `generate --check`) to guarantee the regenerated tree is 100% valid, fresh, and version-consistent before committing.
5. **Scoped staging, commit verification, and leased push:**
   - Read `newManifest` from `<workdir>/.everyharness/manifest.json`.
   - Compute `allowedCommitPaths` (repo-relative POSIX paths): `.everyharness/manifest.json`, `priorPaths` (filtered to allowed/contained paths that `generate` pruned), `Object.keys(newManifest.files)`, and `README.md` (only if `README.md` content changed during step 4).
   - Stage exclusively `allowedCommitPaths` (`git --literal-pathspecs add -A -- <allowedCommitPaths>`). If `git diff --cached --quiet` is clean, set `changed=false`, `committed=false`, and exit `0`.
   - Commit with `GIT_AUTHOR_NAME="github-actions[bot]"`, `GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"` (and matching `GIT_COMMITTER_*`), subject `commit-message`, and a body listing any pruned/deleted files.
   - **Pre-push assertions:** verify `git rev-parse HEAD^` equals `headSha`, every path in `git diff-tree --no-commit-id --name-only -r HEAD` is in `allowedCommitPaths`, and every `executable: true` entry in `newManifest.files` has mode `100755` in `git ls-tree -r HEAD`.
   - **Leased push:** run `git push --force-with-lease=refs/heads/${branch}:${headSha} origin HEAD:refs/heads/${branch}`. (Because `HEAD^ === headSha`, the remote update `headSha -> newSha` is a single-commit fast-forward when the lease holds, while rejecting both concurrent advances and rewound/deleted branches. On push failure—including read-only Dependabot tokens, `persist-credentials: false`, or branch protection—emit an actionable error mentioning branch movement and `actions/checkout` credentials/permissions, and exit `1`.)
   - On success: set `changed=true`, `committed=true`, `commit-sha=<newSha>`, write summary (including pruned paths if any), and exit `0`.

### 6. Monotonic Release Tag Workflow (`.github/workflows/release.yml`)

- Narrow `on.push.tags` from `["v*"]` to `["v*.*.*"]`.
- Keep `publish` permissions at `contents: read` + `id-token: write`.
- Add `major-tag` job:
  - `needs: publish`
  - `if: "!contains(github.ref_name, '-')" ` (stable releases only; prereleases never move `v1`)
  - `permissions: { contents: write }`
  - `concurrency: { group: release-major-tag-${{ github.ref_name && 'v1' }}, cancel-in-progress: false }` (single serialized queue `release-major-tag` across all releases so concurrent tag runs cannot race)
  - Checks out the repo (`fetch-depth: 0`), verifies `action.yml` exists at `$GITHUB_SHA`, fetches all tags, and compares the newly published version against what `refs/tags/v${MAJOR}` currently points to (`refs/tags/v${MAJOR}:package.json` version and any `v${MAJOR}.*.*` tags pointing at `refs/tags/v${MAJOR}^{commit}`). Advances `v${MAJOR}` to `$GITHUB_SHA` via `--force-with-lease="refs/tags/$MAJOR:$OLD_TAG_REF"` when updating an existing tag (or `git push origin "refs/tags/$MAJOR"` when creating it for the first time) **only if** `refs/tags/v${MAJOR}` does not exist yet or points to SemVer `<= ${GITHUB_REF_NAME#v}` (preventing re-runs of older tags from moving `v1` backward while still allowing promotion when an unpromoted higher tag's npm publish failed).

### 7. Testing and Documentation

- **CLI unit & e2e tests (`tests/generate.test.ts`, `tests/check.test.ts`, `tests/manifest.test.ts`, `tests/cli.test.ts`):**
  - Test `generate --check` (clean, modified byte/exec-bit, un-regenerated `everyharness.yaml` / `SKILL.md` edit, missing manifest entry with byte-identical file on disk, pending `README.md` marker update, unowned file conflict -> `exit 1`, tool-stamp-only difference -> `exit 0`).
  - Test symlink escape rejection (symlinked file and symlinked parent directory escaping root) and output-namespace bounds on manifest entries (`validate` / `generate --check` reject `src/foo.ts` or `skills/x/SKILL.md` in manifest with `ConfigError`; `generate` warns and refuses to prune or adopt it).
  - Test `everyharness check` exit-code precedence (`1 > 3 > 2 > 0`).
- **Action tests (`tests/action.test.ts`):**
  - Test `action/run.mjs` against real temporary git repos + local bare git remotes: `mode: check` (clean, stale, drift, schema error, annotation cap <= 10 + `%`/`\r`/`\n` escaping, outputs always populated), `mode: commit` (regeneration + leased push + second-run idempotence no-op, clean-index and clean-workdir preconditions rejecting pre-staged or untracked files, event branch mismatch rejection, fork PR & `merge_group` fallback to `check`, `pull_request_target` refusal, `drift: fail` vs `drift: overwrite`, leased push rejection when remote rewound or advanced, `100755` mode assertion), `version` resolution (`source`, `manifest` `< 1.1.0` rejection, SemVer no-downgrade guard when `manifest.tool > cliVer`), and `win32` fail-fast check.
- **CI dogfood matrix (`.github/workflows/ci.yml`):**
  - Run `uses: ./` with `version: source` on both `ubuntu-latest` and `macos-latest` against a generated `fixtures/kitchen-sink` copy (proving the unbundled `using: 'node24'` `.mjs` entrypoint on hosted Linux and macOS runners).
- **Documentation (`README.md` & `docs/INDEX.md`):**
  - Refresh the top `> [!NOTE]` in `README.md` to reflect npm publication (`npx everyharness`).
  - Add a `## Continuous Integration` section to `README.md` covering:
    1. Recommended `mode: check` workflow (`pull_request` + `merge_group`, `contents: read`, exact tag/SHA + Dependabot guidance vs `@v1`),
    2. Recommended `mode: commit` workflow (`push` to writable branches with branch `concurrency`, `contents: write`, prominent explanation that `GITHUB_TOKEN` pushes don't run `push` checks and leave `pull_request` checks awaiting approval unless a PAT/GitHub App token is passed to `actions/checkout`),
    3. Inputs/outputs table (`mode`, `version`, `drift`, `working-directory`, `commit-message`; `changed`, `committed`, `commit-sha`, `resolved-version`) and Linux/macOS runner requirement,
    4. Plain CLI one-liner (`npx everyharness@1 check`) side-by-side for maintainers who avoid third-party GitHub Actions.
  - Update `docs/INDEX.md` (`README.md` `Owns` globs + new spec and plan rows).

## Left to the Builder

- Internal split under `action/` (`action/run.mjs` alone vs `action/run.mjs` + `action/lib.mjs` for clean unit-test imports, e.g. testing `win32` platform guard and SemVer comparison directly).
- Exact formatting of `$GITHUB_STEP_SUMMARY` markdown and `::group::` log folding.
- Test-only hook in `action/` (e.g. `EH_ACTION_NPM_PACK_DIR` or fake npm shim on `PATH`) so `tests/action.test.ts` exercises npm-install resolution (`default`, `<semver>`, `manifest`, `E404` fallback to `source`) completely offline.
