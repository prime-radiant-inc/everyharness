# everyharness GitHub Action — Design

**Date:** 2026-12-10
**Status:** Draft (pending approval)

## Intent and Why

Plugin repositories built with `everyharness` are typically Markdown components (`skills/`, `commands/`, `agents/`) plus `everyharness.yaml`, often with no local Node toolchain of their own. Maintainers want a drop-in GitHub Action (`uses: prime-radiant-inc/everyharness@v1`) so contributors and web-UI edits don't have to install Node and run `everyharness` locally just to keep 30+ generated harness files in sync—either gating pushes and PRs on drift (`mode: check`) or automatically regenerating and committing updated manifests (`mode: commit`).

An Action also closes a CI gap in `everyharness validate` today: `validate` compares on-disk generated files against `.everyharness/manifest.json` from the *last* generation, which catches hand-edits to generated files but does **not** catch edits to `everyharness.yaml` or skills/commands where `generate` was never re-run. Combining `validate`, `bump --check`, and a `generate` comparison catches both.

At the same time, supply-chain-conscious maintainers avoid opaque or dependency-heavy Actions. Our Action must use **zero third-party sub-actions**, support deterministic version pinning (`manifest`, `<semver>`, and lockfile-verified `source`), and be documented right alongside the plain `npx everyharness` CI recipe for people who prefer not to use GitHub Actions at all.

## Goals, Non-Goals, and Anti-Goals

### Goals
- Ship a root `action.yml` in `prime-radiant-inc/everyharness` usable as `uses: prime-radiant-inc/everyharness@v1`, `@vX.Y.Z`, or `@<commit-sha>`.
- Support `mode: check` (default, read-only CI gate) and `mode: commit` (opt-in regeneration and git push back to the branch).
- Support flexible CLI resolution via `version`: default (the Action's `package.json` version from npm, falling back to `source` when prebuilt or unpublished), explicit `<semver>` / dist-tag, `manifest` (the version recorded in `.everyharness/manifest.json`), and `source` (`npm ci && npm run build` from `${{ github.action_path }}`).
- Update `.github/workflows/release.yml` so semver tags (`v*.*.*`) publish to npm and stable releases automatically fast-forward the major `v1` tag without tripping the exact-version guard.
- Document both `uses: prime-radiant-inc/everyharness@v1` and the plain `npx everyharness` CI equivalent in `README.md`.

### Non-Goals
- Running `everyharness test` in the Action (pulling the ~15 GB `everyharness-container` image is too heavy and close to disk limits for default GitHub-hosted runner pushes; container checks remain an explicit `npx everyharness test` workflow).
- Opening separate regeneration Pull Requests (`mode: pr`) or managing GitHub App / PAT tokens in v1 (`mode: commit` pushes directly to writable branches and falls back to `check` on read-only fork PRs).
- Automatically scaffolding `.github/workflows/` inside `everyharness init` (keeps `init` minimal; copy-pasteable workflows live in `README.md`).
- Editing `docs/BROCHURE.md` or `docs/index.html` (governed by `superpowers-docs` stamp-SHA invariants; out of scope for this change).

### Anti-Goals
- **No third-party sub-actions** inside `action.yml` (no third-party auto-commit or git helpers). Even GitHub's official `actions/setup-node` runs only conditionally if a runner lacks Node `>=20`.
- **Never silently clobber hand-edited generated files** in `mode: commit`: when `.everyharness/manifest.json` exists, `validate` must run *before* `generate` so hand-edits fail loudly with drift instructions.
- **Never stage unrelated workspace files** (`git add -A` across the repo is forbidden; `mode: commit` stages only `everyharness`-owned paths, and `mode: check` never leaves the consumer's working tree dirty).
- **Never recommend or require unsafe `pull_request_target` checkouts** of untrusted fork code.

## Constraints

- Runtime: Node `>=20`, ESM. Action orchestration (`action/run.mjs`) uses only Node built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:os`) so it executes immediately before `everyharness` itself is installed or built.
- Repository invariants: `dist/` stays gitignored; release tags (`vX.Y.Z`) must remain commits on `main` per `.github/workflows/release.yml`'s ancestry guard.
- Runner compatibility: Linux, macOS, and Windows GitHub-hosted runners (`bash` + `node >= 20` + `git`).
- Shell safety: all Action inputs are passed into `action/run.mjs` via `env:` variables—never interpolated into inline shell script strings—preventing injection through `commit-message`, `version`, or `working-directory`.

## Approaches Considered

*(Dropped upfront: a native `using: node20` Action with a committed JS bundle. This repo gitignores `dist/`, and `release.yml` requires tags to point at commits on `main`, ruling out committed build bundles.)*

1. **Composite `action.yml` that always builds `${{ github.action_path }}` from source (`npm ci && npm run build`)**
   - *Pros:* Lockfile-verified (`package-lock.json` SHA-512 hashes); works identically on tags, commit SHAs, `@main`, and `uses: ./`.
   - *Cons:* Downloads all 104 `devDependencies` (`vitest`, `vite`, `esbuild`, `rollup`, `typescript`) on every user CI run instead of just the 8 runtime packages (~6–10s vs ~1–2s), and strictly ties CLI version === Action git ref (preventing repos from pinning CLI `1.0.0` or matching `.everyharness/manifest.json` across minor Action updates).

2. **Composite `action.yml` that only installs `everyharness@<version>` from npm**
   - *Pros:* Fast (~1–2s, 9 pure-JS packages total) and decouples CLI version from Action version.
   - *Cons:* Weakens commit-SHA pinning (runtime `npm install` has no lockfile) and cannot test unreleased commits or `uses: ./` without a source fallback anyway.

3. **Reusable workflow (`.github/workflows/everyharness.yml` via `workflow_call`)**
   - *Pros:* Bundles `actions/checkout` and job permissions in one call.
   - *Cons:* Cannot compose as a step inside an existing CI job, awkward `uses:` path, and ineligible for GitHub Marketplace listing.

### Chosen Approach: Hybrid Composite `action.yml` (`1 + 2` via `version` input)

Combine Approaches 1 and 2 behind a single `version` input: default to installing the Action's matching `package.json` version from npm (falling back automatically to a `source` build if `${{ github.action_path }}/dist/cli.js` is already prebuilt in local CI or if the version is not yet on npm), while supporting explicit `version: <semver>`, `version: manifest`, and `version: source`. For ~10 lines of extra resolution code, normal users get fast 9-package runs, `check` users can pin to `.everyharness/manifest.json` so minor `everyharness` releases don't break unrelated PRs, and SHA-pinners still get lockfile-verified `source` builds.

## Detailed Design

Items marked *(Design call)* are builder proposals settled for consistency with existing `everyharness` behavior.

### 1. Action Interface (`action.yml`)

- **Metadata** *(Design call)*:
  - `name: everyharness`
  - `description: Validate or auto-regenerate multi-harness coding-agent plugin files from everyharness.yaml`
  - `branding: { icon: layers, color: blue }`
- **Inputs**:
  - `mode`: `'check'` (default) | `'commit'`. Any other value exits `1` with an error.
  - `version`: `''` (default) | `'manifest'` | `'source'` | `<npm semver or dist-tag>`.
  - `working-directory`: `'.'` (default) — plugin directory relative to `$GITHUB_WORKSPACE`.
  - `commit-message`: `'chore: regenerate everyharness files'` (default) — commit message used when `mode: commit` commits changes.
- **Outputs**:
  - `changed`: `'true'` | `'false'` — whether generated outputs differed from the checked-out tree.
  - `committed`: `'true'` | `'false'` — whether `mode: commit` created and pushed a commit *(Design call)*.
  - `resolved-version`: exact CLI version or `'source@<version>'` executed *(Design call)*.
- **Composite Steps** *(Design call)*:
  1. `node-check` (`shell: bash`): checks if `node` is on `PATH` with major version `>= 20`; writes `need_node=true|false` to `$GITHUB_OUTPUT`.
  2. Conditional `actions/setup-node@v4` (`if: steps.node-check.outputs.need_node == 'true'`, `node-version: '22'`). Skipped on all standard GitHub-hosted runners where Node 20+ is preinstalled.
  3. `run` (`shell: bash`): executes `node "${GITHUB_ACTION_PATH}/action/run.mjs"` with all inputs and `GITHUB_ACTION_PATH` passed via `env:`.

### 2. CLI Version Resolution (`action/run.mjs`)

Let `actionVersion` be `version` read from `${GITHUB_ACTION_PATH}/package.json`.

- **`version: 'source'`**:
  - If `${GITHUB_ACTION_PATH}/dist/cli.js` and `${GITHUB_ACTION_PATH}/node_modules` already exist, run `${GITHUB_ACTION_PATH}/dist/cli.js` directly.
  - Otherwise, copy `package.json`, `package-lock.json`, `tsconfig.json`, `src/`, `schemas/`, and `checks/` into `$RUNNER_TEMP/everyharness-src-<pid>`, run `npm ci --no-audit --no-fund && npm run build` there (never mutating `${GITHUB_ACTION_PATH}`), and execute the resulting `dist/cli.js`.
- **`version: 'manifest'`**:
  - Read `<workdir>/.everyharness/manifest.json` and extract `<ver>` from `"tool": "everyharness@<ver>"`.
  - Fail (`exit 1`) with an actionable message if the manifest is missing, unreadable, or `"tool"` does not match `/^everyharness@([a-zA-Z0-9._-]+)$/`.
  - Install `everyharness@<ver>` via `npm install --no-save --no-audit --no-fund --prefix <temp-prefix> "everyharness@<ver>"` and resolve `<temp-prefix>/node_modules/everyharness/dist/cli.js` *(Design call: invoking `node .../dist/cli.js` directly avoids `.cmd` wrapper differences on Windows)*.
- **`version: ''` (default)**:
  - If `${GITHUB_ACTION_PATH}/dist/cli.js` already exists on disk (e.g., `uses: ./` in `everyharness`'s own CI after `npm run build`), run it directly *(Design call: ensures PR CI tests the PR's built code rather than the older npm release)*.
  - Otherwise, attempt to install `everyharness@${actionVersion}` from npm into `<temp-prefix>`. If npm fails because that exact version is not published yet (`E404` / `ETARGET`), emit a `::notice::` and fall back to the `source` build path; fail loudly on any other network/install error.
- **`version: '<explicit>'`**:
  - Validate `<explicit>` against `/^[a-zA-Z0-9._-]+$/` (reject invalid strings with `exit 1`).
  - Install `everyharness@<explicit>` from npm into `<temp-prefix>`; fail loudly without fallback if npm cannot resolve it.

### 3. `mode: check` Behavior *(Design call)*

1. Run `everyharness validate --dir <workdir>`. On non-zero exit, emit `::error` annotations for drift/schema/config lines, write a failure summary to `$GITHUB_STEP_SUMMARY`, and exit with that code.
2. Run `everyharness bump --check --dir <workdir>`. On non-zero exit, emit `::error` + step summary and exit with that code.
3. Verify `generate` produces no changes **without mutating `<workdir>`**:
   - Copy `<workdir>` to `$RUNNER_TEMP/everyharness-check-<pid>`, excluding `.git` and `node_modules`.
   - Run `everyharness generate --dir <temp-copy>` (without `--force`). On non-zero exit, emit `::error` and propagate exit code.
   - Compare owned paths between `<workdir>` and `<temp-copy>`:
     - every path in `<workdir>/.everyharness/manifest.json` (`files`),
     - every path in `<temp-copy>/.everyharness/manifest.json` (`files`),
     - `README.md` (if present in either directory).
     - **Version-stamp noise rule:** `.everyharness/manifest.json` itself is *not* flagged if its only difference is `"tool": "everyharness@..."` while every generated file's bytes (and POSIX executable bit) and `README.md` match. This prevents patch releases of `everyharness` that don't alter a plugin's outputs from failing `mode: check`.
   - If any owned file was added, modified, executable-bit-changed (on POSIX), or pruned: set `changed=true`, `committed=false`, emit `::error file=<repo-rel-path>::Out of date with everyharness.yaml — run 'npx everyharness generate'` per path, write the list of changed files and diffs to logs and `$GITHUB_STEP_SUMMARY`, and exit `3`.
   - Otherwise: set `changed=false`, `committed=false`, write a clean summary, and exit `0`.

### 4. `mode: commit` Behavior *(Design call)*

1. **Fork PR detection:** Read `$GITHUB_EVENT_PATH` when `GITHUB_EVENT_NAME === 'pull_request'`. If `pull_request.head.repo.full_name !== GITHUB_REPOSITORY`, emit `::notice::Fork pull request has a read-only token; falling back to check mode` and execute the `mode: check` flow above (`committed=false`).
2. **Branch target & `pull_request` merge-commit handling:**
   - For same-repo `pull_request`: `actions/checkout` defaults to checking out `refs/pull/<n>/merge`. Target branch is `GITHUB_HEAD_REF` (from `pull_request.head.ref`). If current `HEAD` SHA !== `pull_request.head.sha`, fetch `origin/${GITHUB_HEAD_REF}`, verify its tip still equals `pull_request.head.sha` (if the branch moved ahead while queued, emit a `::warning::` and exit `1` rather than racing newer commits), and `git checkout --detach <pull_request.head.sha>`.
   - For `push` / `workflow_dispatch` where `GITHUB_REF` starts with `refs/heads/`: target branch is `${GITHUB_REF#refs/heads/}`.
   - For any other ref (e.g., tag push or detached checkout without PR head metadata): exit `1` with an error explaining `mode: commit` requires a branch ref or `pull_request`.
3. **Pre-generation drift guard:** If `<workdir>/.everyharness/manifest.json` exists, run `everyharness validate --dir <workdir>` **before** `generate`. If `validate` fails (e.g., a generated file was hand-edited or config is invalid), exit immediately without clobbering the file. Record `priorManifestPaths` (empty if no prior manifest).
4. **Regenerate and verify:**
   - Check whether `README.md` existed and capture its pre-generate content (if any).
   - Run `everyharness generate --dir <workdir>` (without `--force`).
   - Run `everyharness validate --dir <workdir>` and `everyharness bump --check --dir <workdir>` so invalid schemas or out-of-sync `release.files` fail before anything is committed.
5. **Noise check & scoped staging:**
   - Read `newManifestPaths` from `<workdir>/.everyharness/manifest.json`.
   - Let `ownedFiles` (relative to `<workdir>`) be `priorManifestPaths ∪ newManifestPaths` plus `README.md` (only if `README.md` content changed during step 4).
   - Check `git status --porcelain -- <ownedFiles>` (plus whether `.everyharness/manifest.json` itself is untracked/new).
   - If `ownedFiles` has **no** git changes and `.everyharness/manifest.json` was already tracked (meaning at most `.everyharness/manifest.json`'s `"tool"` version string changed): restore `<workdir>/.everyharness/manifest.json` with `git checkout --`, set `changed=false`, `committed=false`, and exit `0`.
   - Otherwise, stage **only** `[...ownedFiles, '.everyharness/manifest.json']` (resolved to repo paths) so unrelated dirty/untracked files in the runner workspace are never committed.
6. **Commit and push:**
   - Commit with `-m "$INPUT_COMMIT_MESSAGE"` using `GIT_AUTHOR_NAME="github-actions[bot]"`, `GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"` (and matching `GIT_COMMITTER_*` env vars, leaving git config untouched).
   - Push via `git push origin "HEAD:refs/heads/${targetBranch}"`.
   - Set `changed=true`, `committed=true`, write committed file list to `$GITHUB_STEP_SUMMARY`, and exit `0`.

### 5. Release Tag Workflow (`.github/workflows/release.yml`)

- Change `on.push.tags` from `["v*"]` to `["v*.*.*"]` so major tags (`v1`) do not trigger npm publish or fail the `tag == package.json` check.
- Keep `publish` permissions at `contents: read` + `id-token: write`.
- Add a dependent job `major-tag` (`needs: publish`, `if: "!contains(github.ref_name, '-')"`, `permissions: { contents: write }`) that fast-forwards the major tag (`v1` for `v1.x.y`) to `$GITHUB_SHA` and force-pushes `refs/tags/v${MAJOR}` to `origin`. Prerelease tags (`v1.1.0-rc.1`) do not move the floating major tag.

### 6. Testing and Documentation

- **Automated tests (`tests/action.test.ts`):** exercise `action/run.mjs` against real temporary git repos and local bare git remotes—covering `mode: check` (clean, hand-edited drift, un-regenerated config/skill edit without dirtying workdir, `bump --check` failure, tool-version-stamp-only no-op, monorepo `working-directory`), `mode: commit` (regeneration + push, scoped staging leaving unrelated untracked files untouched, first-time bootstrap without prior manifest, pre-generate `validate` refusal on hand-edited manifest file, fork-PR fallback to `check`, same-repo `pull_request` merge-commit checkout + push to `GITHUB_HEAD_REF`), and `version` resolution (`manifest`, local prebuilt `dist/cli.js`, invalid inputs).
- **CI dogfood step (`.github/workflows/ci.yml`):** add an integration step/job running `uses: ./` against a generated `fixtures/kitchen-sink` directory on a real GitHub runner.
- **Documentation (`README.md` & `docs/INDEX.md`):** add a `## Continuous Integration` section to `README.md` showing `mode: check`, `mode: commit` (noting `permissions: contents: write`, concurrency/trigger guidance, and that `GITHUB_TOKEN` pushes don't re-trigger workflows), the Action inputs/outputs, and the plain `npx everyharness` one-liner side-by-side for maintainers who prefer not to use Actions. Update `docs/INDEX.md` to add `action.yml, action/**` to `README.md`'s `Owns` column and record the new spec/plan rows.

## Left to the Builder

- Internal code organization under `action/` (single `action/run.mjs` vs `action/run.mjs` + `action/lib.mjs` for direct unit-test imports).
- Exact formatting of `$GITHUB_STEP_SUMMARY` markdown and `::group::` log sections.
- Test harness mechanics for offline `version: manifest` / explicit npm version tests (e.g., an internal test-only env override for npm registry/cache or local tarball install so `vitest` never hits the network).
