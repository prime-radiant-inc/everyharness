# everyharness

> [!NOTE]
> **v1.1.0.** `everyharness` is published on npm (`npx everyharness`). The `everyharness.yaml` schema and generation-manifest format remain stable across 1.x. In CI, `everyharness check` catches config, schema, release-version, and generation-freshness drift in one command, and `uses: prime-radiant-inc/everyharness@v1` runs it as a zero-dependency GitHub Action (see [docs/BROCHURE.md](docs/BROCHURE.md) for background).

Generate a coding-agent plugin for every harness from one config file.

What it is and who it's for: [docs/BROCHURE.md](docs/BROCHURE.md).

The goal: one `everyharness.yaml` as the source of truth, with
`everyharness generate` emitting native plugin manifests, bootstrap wiring,
docs, and tests for every supported coding-agent harness (Claude Code, Codex,
Gemini CLI, Cursor, Copilot CLI, OpenCode, Pi, Kimi Code, Hermes, Devin CLI,
Factory Droid, Grok Build CLI, Antigravity). Generated files are committed;
`everyharness check` catches drift in CI.

## Usage

```bash
npx everyharness init              # scaffold a new plugin
npx everyharness import            # convert an existing Claude-format plugin
npx everyharness generate          # emit per-harness files from everyharness.yaml
npx everyharness generate --check  # verify generated files and manifest are up to date without writing (exit 3 = stale)
npx everyharness validate          # manifest drift + schema checks (exit 1 = config error, 3 = drift, 2 = schema)
npx everyharness check             # validate + bump --check + generate --check in one CI gate (add --format github for annotations; exit 1 = config, 3 = drift/stale, 2 = schema)
npx everyharness matrix            # component-support matrix
npx everyharness test              # container-backed offline install checks (needs docker; exit 2 = failed checks)
npx everyharness bump 1.2.3        # set the version everywhere + regenerate (also --check / --audit; reads release:)
```

`everyharness test` runs two offline tiers inside the container: first it parses every generated harness manifest and confirms referenced paths exist, then it performs a **real install** of the plugin into each harness CLI (claude, codex, gemini, opencode, grok, droid, hermes, copilot, pi) and asserts the CLI actually enumerates the plugin's skills — the check that catches a manifest that parses but is wired to the wrong place. Harnesses with no offline enumeration path (kimi, cursor, devin) are reported as `skip`. It pulls ghcr.io/prime-radiant-inc/everyharness-container on first use (large image, ~15GB, linux/amd64) — prefetch with `docker pull` if you want progress control.

**Current status: generation works via 11 adapters covering 12 harnesses (Antigravity, the 13th on the goal list, is still roadmap); `init` scaffolds, `import` converts Claude-format plugins, every generation emits install docs + a support matrix, and `everyharness test` runs offline manifest checks plus real per-harness install + skill-enumeration checks for all harnesses inside the shared container image (ghcr.io/prime-radiant-inc/everyharness-container). The superpowers dogfood test regenerates all eight of superpowers' hand-maintained manifests, semantically identical (JSON key order and formatting are explicitly not compared).**

## Continuous Integration

Keep generated files synchronized on every PR and push using the zero-dependency Node 24 GitHub Action (`uses: prime-radiant-inc/everyharness@v1`), or run `npx everyharness@1 check` directly.

> [!NOTE]
> **Supported runners:** The GitHub Action v1 supports **Linux and macOS runners only** (`ubuntu-latest` or `macos-latest`). Windows (`win32`) exits `1` because `core.autocrlf` and dropped `100755` executable bits break manifest fidelity. Both `git` and `npm` must be on `PATH` (preinstalled on GitHub-hosted runners; self-hosted runners should add `actions/setup-node` first).

### Read-Only Gate (`mode: check`, recommended)

Use `mode: check` (the default) on pull requests and merge queues to fail fast when `everyharness.yaml`, skills, release versions, or generated manifests fall out of sync:

```yaml
name: everyharness
on:
  pull_request: {}
  merge_group: {}

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: prime-radiant-inc/everyharness@v1
```

**Pinning & version stability:**
- `@v1` tracks the latest stable `v1.x.y` release. If you want minor `everyharness` updates not to turn unrelated PRs red when generated output evolves, pass `version: manifest` in `mode: check` so CI runs the exact SemVer recorded in `.everyharness/manifest.json` until you regenerate explicitly.
- For strict supply-chain pinning, pin `@v1.1.0` or `@<commit-sha>` and keep it current with Dependabot (`github-actions`). Setting `@<commit-sha>` together with `version: source` verifies `package-lock.json` via `npm ci --ignore-scripts` and builds from the Action checkout, whereas npm installs (`''`, `'manifest'`, `<semver>`/range, or `npx`) pin the `everyharness` version while resolving its 8 pure-JS runtime dependencies within semver ranges.
- **No-downgrade guard:** If `.everyharness/manifest.json` records a CLI newer than the resolved CLI (`>= 1.1.0`), the Action exits `1` rather than downgrading outputs.

### Auto-Regenerate on Branch Pushes (`mode: commit`)

Use `mode: commit` on non-`main` branch pushes when contributors edit `everyharness.yaml` or Markdown skills without Node installed locally:

```yaml
name: everyharness-autocommit
on:
  push:
    branches:
      - "**"
      - "!main"

permissions:
  contents: write

concurrency:
  group: everyharness-${{ github.ref }}
  cancel-in-progress: false

jobs:
  regenerate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        # To trigger CI checks on bot commits, pass a PAT or GitHub App token:
        # with:
        #   token: ${{ secrets.EVERYHARNESS_BOT_TOKEN }}
      - uses: prime-radiant-inc/everyharness@v1
        with:
          mode: commit
```

> [!IMPORTANT]
> **`GITHUB_TOKEN` pushes do not trigger CI checks.** `mode: commit` reuses `actions/checkout`'s persisted credentials: commits pushed with the default `GITHUB_TOKEN` never trigger `push` workflows, leave `pull_request` workflows awaiting maintainer approval, and cannot satisfy branch rules requiring signed commits. If your repository requires CI checks on auto-generated commits before merge, pass a fine-grained PAT or GitHub App token to `actions/checkout`'s `token:` input and pair it with a `mode: check` workflow on `pull_request` and `merge_group`.

`mode: commit` enforces strict safety preconditions before modifying or pushing files:
- Refuses `pull_request_target` (`exit 1`), falls back to read-only `mode: check` (`committed: 'false'`) on `merge_group` and fork/missing-payload `pull_request` events, and only writes on `push`, same-repo `pull_request`, or `workflow_dispatch` (exiting `1` on all other events).
- Requires an attached branch matching the triggering ref (`GITHUB_REF` on `push`/`workflow_dispatch`, `GITHUB_HEAD_REF` on `pull_request`), an empty repo-wide git index, and a clean `working-directory`.
- Stages only manifest-tracked, pruned, and `README.md` marker paths, asserts `100755` modes in the git tree, and pushes with `--force-with-lease`.
- **Drift policy (`drift: overwrite` default, `drift: fail` opt-in):** By default in `mode: commit`, `drift` resolves to `'overwrite'` — regenerating over drifted manifest-tracked files without passing `--force` over unowned files. Set `drift: fail` if you want `mode: commit` to abort (`exit 3`) whenever generated files were edited by hand.

### Without Third-Party Actions (Plain CLI)

If your team avoids third-party GitHub Actions, run the CLI directly. On GitHub-hosted `ubuntu-latest` and `macos-latest` runners, Node 24 and `npm` are preinstalled — so not even `actions/setup-node` is required (add `actions/setup-node@v6` only if pinning Node on self-hosted runners).

#### Read-only PR & merge-queue check

Pass `--format github` to get the exact same `<= 10` inline PR diff annotations (with `::stop-commands::` stderr wrapping) as the Action, using only `actions/checkout@v6`:

```yaml
name: everyharness
on:
  pull_request: {}
  merge_group: {}

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - run: npx --yes everyharness@1.1.0 check --format github
```

#### Plain-CLI auto-regeneration

If you also want CI auto-regeneration without third-party Actions, use a short `run:` step that reuses `actions/checkout`'s persisted credentials (`GITHUB_TOKEN` caveats above still apply):

```yaml
name: everyharness-autocommit
on:
  push:
    branches:
      - "**"
      - "!main"

permissions:
  contents: write

concurrency:
  group: everyharness-${{ github.ref }}
  cancel-in-progress: false

jobs:
  regenerate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - run: |
          set -euo pipefail
          if ! npx --yes everyharness@1.1.0 check --format github; then
            npx --yes everyharness@1.1.0 generate
            npx --yes everyharness@1.1.0 check --format github
            git config user.name "github-actions[bot]"
            git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
            git add -A
            git diff --cached --quiet || (git commit -m "chore: regenerate everyharness files" && git push --force-with-lease)
          fi
```

### Action Inputs and Outputs

| Input | Default | Description |
| --- | --- | --- |
| `mode` | `check` | `'check'` (read-only gate) or `'commit'` (regenerate and push with `--force-with-lease`). |
| `version` | `''` | CLI version (`>= 1.1.0`): Action version from npm (`''`), `'manifest'`, `'source'`, or an explicit npm semver, range (`^1.1.0`, `~1.1.0`), or dist-tag. |
| `drift` | `''` | Pre-generate drift policy in `mode: commit`: `'overwrite'` (default in `commit` mode; regenerates over drifted manifest-tracked files without `--force`) or `'fail'` (abort `exit 3`). Must be omitted or `'fail'` in `mode: check`. |
| `working-directory` | `.` | Plugin root directory relative to `$GITHUB_WORKSPACE` (verified inside workspace and git root). |
| `commit-message` | `chore: regenerate everyharness files` | Commit message subject used in `mode: commit`. |

All outputs are written to `$GITHUB_OUTPUT` on every exit path:

| Output | Description |
| --- | --- |
| `changed` | `'true'` if generated files drifted or changed, else `'false'`. |
| `committed` | `'true'` if a commit was pushed in `mode: commit`, else `'false'`. |
| `commit-sha` | 40-character SHA of the pushed commit when `committed` is `'true'`, else `''`. |
| `resolved-version` | Resolved CLI semver (e.g. `'1.1.0'`) or `'source@<version>'`, else `''` on early failure. |

## Configuration

`everyharness.yaml` has four sections, and each has one job: the top-level
keys describe the plugin; `harnesses.<name>` holds per-harness behavior and
manifest patches; `marketplace` is the distribution descriptor; `release` is
version-bump bookkeeping.

### `bootstrap`

The optional `bootstrap` key wires a plugin's discovery skill (or a generated
equivalent) into every harness. It's a tagged value — exactly one of three
forms:

```yaml
bootstrap: generate                       # synthesize a bootstrap file from the plugin's skill list
# bootstrap: none                         # skip bootstrap wiring entirely (same as omitting the key)
# bootstrap: { skill: using-my-plugin }   # point at a hand-written skill; object form only when a parameter is needed
```

- **`generate`** — string literal. everyharness synthesizes a bootstrap file
  from the plugin's skill list instead of pointing at a hand-written skill.
- **`none`** — string literal, same as omitting `bootstrap` entirely. Skips
  bootstrap wiring.
- **`{ skill: <name> }`** — object form. `<name>` is a skill (under
  `components.skills`) invoked as the bootstrap; generation fails if the
  skill doesn't exist.

Whether claude-code and cursor (the harnesses with a shell-hook tier) emit
their own generated SessionStart hook and merged `hooks.json` /
`hooks-cursor.json` pointer is controlled per-harness under `harnesses.<name>.hooks`,
not here — see below.

### `harnesses`

The `harnesses` block holds everything harness-specific: which harnesses to
skip, whether a harness emits its own hooks instead of the generated ones,
and per-harness patches to that harness's generated manifest.

```yaml
harnesses:
  exclude: [devin]              # skip these harnesses entirely
  claude-code:
    hooks: own                  # 'generated' (default) | 'own'
    manifest:
      repository: null          # null deletes the inherited field
  kimi:
    manifest:
      displayName: Kimi Code
```

- **`exclude`** — harness names to skip generation for entirely.
- **`<name>.hooks`** — `generated` (default) or `own`. Set `own` when a
  plugin hand-crafts its own hooks for this harness and wants everyharness to
  leave that harness's hooks wiring alone: everyharness emits no hook files
  and forces no manifest hooks pointer for it. Only valid on hook-emitting
  harnesses (`claude-code`, `cursor`), and only when `bootstrap` is
  `generate` or `{ skill: ... }` — under `bootstrap: none` there are no
  generated hooks to suppress, so it's a config error.
- **`<name>.manifest`** — patches deep-merged into that harness's generated
  manifest, on top of the top-level config fields. Arrays and scalars are
  replaced wholesale; objects are merged recursively. A literal `null` at any
  nesting depth is always a **delete sentinel** that removes the inherited
  field — essential when a field is required for some harnesses but must be
  absent in others (e.g. kimi's plugin.json format doesn't include
  `repository`, while claude-code's does). Because of this, a literal `null`
  value can't be set through `manifest` at all; emit it via an adapter's
  custom field logic instead. (Arrays are replaced wholesale, so a `null`
  entry inside an array passes through unaffected.)

Any key under `harnesses:` other than `exclude` must be a known adapter name
(the registry in `src/adapters/index.ts`) — an unrecognized name is a config
error naming the key and the valid set.

### `marketplace`

The optional `marketplace` block shapes the Claude Code marketplace descriptor
(`.claude-plugin/marketplace.json`) and the generated install doc. Every field
is optional; omit the block entirely to get the local-dev defaults.

```yaml
marketplace:
  name: my-plugin-market            # marketplace listing name; default <name>-dev
  description: My plugin's channel  # default "Development marketplace for <name>"
  source: local                     # local (default) | repository | an http(s) URL
  strict: true                      # emitted on the plugin entry only when set
  category: Developer Tools         # optional listing category
  tags: [demo, fixture]             # optional listing keywords
```

- **`name`** — the marketplace's listing name. Install ids are
  `<plugin>@<name>`. Default: `<name>-dev`.
- **`description`** — the marketplace description. Default:
  `Development marketplace for <name>`.
- **`source`** — where the plugin entry is installed from. `local` (default)
  emits `source: "./"` (the plugin lives in this repo). `repository` emits a
  URL source pointing at the top-level `repository` field — so **`source:
  repository` requires a top-level `repository`** and generation fails without
  it. An explicit `http(s)://` URL is used verbatim as the URL source.
- **`strict`** — emitted on the plugin entry only when set (`true` or `false`);
  omitted otherwise.
- **`category`** / **`tags`** — optional listing metadata (`tags` becomes the
  entry's `keywords`).

Design: `docs/superpowers/specs/2026-08-10-everyharness-design.md`.

### `release`

The CLI command is still `everyharness bump`; it reads the `release:` block.
`bump` sets the plugin version in one place and propagates it — the
replacement for per-repo bump scripts like superpowers'
`scripts/bump-version.sh`. Because `everyharness.yaml` is the version source of
truth and `generate` rebuilds every harness manifest from it, you never list
those generated files here: bump rewrites `everyharness.yaml`, then regenerates.
The `release` block only names the extra, *non-generated* files that also carry
the version.

```yaml
release:
  files:
    - { path: release.json, field: version }   # a version-bearing file everyharness does not generate
      # note: package.json is usually generated (by the opencode/pi adapters) — declaring
      # a generated file here is a ConfigError; generate already bumps those
  audit:
    exclude:
      - CHANGELOG.md                            # files the audit should ignore (glob, matched per path segment)
      - "*.lock"
```

- **`files`** — extra files to rewrite, each a `{ path, field }` where `field`
  is a dotted path (`version`, `plugins.0.version`) that must already exist as a
  string in a `.json`, `.yaml`, or `.yml` file. everyharness.yaml is always
  bumped and is not listed here.
- **`audit.exclude`** — glob patterns the `--audit` scan skips. A pattern is
  matched against the basename or any single path segment (grep
  `--exclude`/`--exclude-dir` semantics). A pattern containing `/` (e.g.
  `docs/CHANGELOG.md`) never matches anything, since no single segment
  contains a `/` — exclude by basename or directory name instead.

Three modes, exactly one per invocation:

```bash
everyharness bump 1.2.3   # rewrite everyharness.yaml + declared files, regenerate, then audit
everyharness bump --check # print each version and detect drift
everyharness bump --audit # scan the repo for stray occurrences of the current version
```

- **`bump <version>`** validates the version against the schema's semver rule,
  rewrites everyharness.yaml (comments preserved) and every declared file,
  regenerates all harness manifests, then runs the audit. Missing declared files
  are reported as `SKIP (missing)`.
- **`--check`** prints each declared file's version (or `MISSING`) plus
  `everyharness.yaml`, and flags drift when versions disagree, a declared file
  is missing, or a generated file no longer matches the manifest.
- **`--audit`** greps every non-generated, non-declared, non-excluded text file
  for the current version string and reports occurrences you may have missed.

Exit codes: `0` clean, `1` config error, `3` drift (from `--check`). `--audit`
is advisory and always exits `0`.

## License

MIT
