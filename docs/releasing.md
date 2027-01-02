# Releasing wld

This document is wld's release policy. It does not define policy for wld users releasing other repositories; in those
repositories, discover and follow the repository's release policy and automation first.

## Release operations

wld supports three release operations:

- **Create Candidate** — publish a prerelease build for dogfooding and validation.
- **Promote Candidate** — rebuild the exact Candidate source commit with Stable identity and publish it as Stable.
- **Create Stable Directly** — exceptional path for a Stable release without a Candidate.

The `/release` prompt asks which operation to run before inspecting this policy in detail. All release commands are
non-interactive so the prompt can own user choices and final confirmation.

## Tags and channels

- Stable tags use `vMAJOR.MINOR.PATCH`, for example `v0.8.12`.
- Candidate tags use `vMAJOR.MINOR.PATCH-rc.N`, for example `v0.8.12-rc.1`.
- Candidate ordinals start at `1` and compare numerically.
- The Candidate tag is the canonical source reference. Do not store a duplicate source commit hash in release metadata.
- A Candidate release must be a GitHub prerelease and must not become GitHub latest.
- Stable releases are non-prereleases and become GitHub latest only after qualification and artifact publication
  succeed.

## Immutability boundary

**An unreleased tag is mutable. A released tag is immutable.** A local or remote tag is only a release attempt. Pushing
the tag or running tag-triggered CI does not make it immutable. The tag becomes immutable only when a GitHub Release
exists for that tag.

Before a GitHub Release exists, you may delete the remote and local tag and recreate it at a corrected commit. The
normal recommendation after failed CI is to move it to the immediate next commit containing the fix, but that is a
recommendation, not a prerequisite or a reason to refuse. Multiple intervening commits, a changed `HEAD`, or a previous
workflow run do not make an unreleased tag immutable.

If moving the tag would include unexpected commits or depart from the normal release operation, you may state that
concern once. If the user then confirms that they understand and still directs the move, you MUST comply. Re-verify
immediately before deletion that no GitHub Release exists for the tag, then perform the requested move.

As soon as a GitHub Release exists—even if qualification, asset upload, or the later notes edit is incomplete—the tag
must continue to identify the same commit forever. Do not delete the GitHub Release to make the tag reusable. Never move
a tag after its GitHub Release has been created.

The default installer and schema URLs use GitHub `/releases/latest`; therefore a Candidate must never displace the
current Stable channel. To dogfood a Candidate explicitly, install by tag:

```bash
bash install.sh vX.Y.Z-rc.N
```

## Required tools and authentication

Release operators need:

- `git` with push access to this repository.
- Bun from the release checkout’s root `.bun-version`. Run `bun run install:locked` before qualification.
- `gh` authenticated to GitHub with permission to read releases before tagging, verify Candidate releases during
  promotion, and edit release notes after CI publishes assets (`gh auth status` should pass for the target account).

## Binary runtime

Release binaries use pinned Bun, frozen root/docs dependency graphs, and the Bun Workspace build.
Releases publish four targets: Linux and macOS on x64 and ARM64. Windows builds, release assets, checks,
and WinGet manifest preparation and submission are paused by owner decision. Existing Windows assets stay available
at their original tags; runtime and packaging source remains for later reactivation. Artifact metadata uses the
existing platform triples; the embedded build identity includes the Bun compiler and dependency graph.
`--remote-preflight` reports the executing runtime and its version so qualification rejects
an unexpected Bun version. Bun runs the source tests and the native package verification tools.
Remote container and historical documentation publishing conversion remain tracked transition work.

The Bun binary gate retains bundled-reference extraction, image resizing, Plans UI, and Plan/code
review checks. Native Unix archive and Homebrew checks still gate publication. This compiler change
does not publish to Stable channels during a Candidate release or restore automatic WinGet submission.

## Release source

A new Candidate series uses `release/vMAJOR.MINOR.PATCH` as its Release Branch. RC1 resolves current `HEAD`, then
atomically publishes that commit as both the new Release Branch and the annotated RC1 tag. If the remote branch already
exists while RC1 is absent, the command treats this as a retry or name conflict: it uses the pushed branch tip, shows
that source, and never resets the branch from `HEAD`. The current branch does not need to be `main`, `HEAD` does not
need to match an upstream branch, and the working tree does not need to be clean. Staged, unstaged, and untracked
changes are not released because they are not part of the selected commit.

Later Candidates resolve the live pushed Release Branch from `origin` and tag that exact commit. They do not use current
`HEAD`, a local branch, a cached remote-tracking branch, or unpushed fixes. The selected commit must descend from the
previous Candidate. If the Release Branch is missing, changed during preflight, or has unrelated history, stop without
publishing a tag.

Only release fixes belong on an active Release Branch. Apply each fix there first and push it. To explicitly
forward-port the fix to `main`, merge the pushed Release Branch into `main` and push `main` before creating the next
Candidate. Verify that the fix commit is an ancestor of the pushed `main`; do not count a cherry-pick or a conflict
resolution that drops the fix as integration. Never merge `main` into an active Release Branch. Git cannot classify a
commit as a fix; review enforces this scope. A Plan for a release fix must set its target branch to the applicable
Release Branch. Ordinary feature Plans continue to target `main`.

The grandfathered Candidate series `v0.8.16`, `v0.9.0`, `v0.9.2`, `v0.9.3`, `v0.9.4`, `v0.9.6`, and `v0.10.1` retain the
old `HEAD` source rule. This fixed list does not grow automatically. A missing branch does not make a new series legacy.

Direct Stable operations continue to release the commit resolved by `HEAD`. Promotion resolves the Candidate tag from
`origin` and creates the Stable tag at that tag's peeled commit, even if the Release Branch has advanced. It must never
promote current `HEAD` by accident.

Before confirmation, show the selected source commit, target tag, and Release Branch publication when applicable. The
release command tags an explicit commit and does not switch branches or alter working files. GitHub Actions is the
authoritative release qualification environment. Its `release-gate` workflow resolves the tag to one exact commit for
product checks and builds. It runs Ubuntu static checks and source tests alongside macOS source and package checks,
container checks, binary smoke checks, and compilation.
Asset preparation follows compilation immediately. Native Linux and macOS checks execute the actual release archives;
Homebrew checks also consume the checked release bytes. Publication requires every gate to succeed,
including all reusable platform workflows. A failed, skipped, or cancelled required gate blocks publication.
Preparation never publishes release bytes. Windows checks do not run while Windows publication is paused.

## Commands

Use these repository-owned commands instead of hand-writing tag or build commands:

```bash
bun run release:candidate --tag vX.Y.Z-rc.N [--dry-run]
bun run release:promote --candidate vX.Y.Z-rc.N [--dry-run]
bun run release:stable --tag vX.Y.Z [--dry-run]
bun run release:mac-runner [--count <n>] [--parallel]
bun run release:metadata --tag vX.Y.Z[-rc.N]
bun run release:check --build-version vX.Y.Z[-rc.N]
git clone https://github.com/RunWield/homebrew-tap.git <dir>
bun run package:homebrew --wld-tag vX.Y.Z --output <dir>
bun run package:homebrew:check --tap <dir>
bun run package:windows --tag vX.Y.Z --binary <path-to-wld.exe> --output <dir>
bun run package:windows:check --package <dir>/wld-vX.Y.Z-windows-x64.zip
bun run package:winget --tag vX.Y.Z --output <dir>
```

Dry runs perform read-only tag, version, and source preflight and print the proposed tag target and tag push. They must
not require a clean working tree, run local release qualification, create local tags, push remote tags, create host
releases, or leave repository files behind.

## Candidate creation

1. Choose the next Candidate tag.
2. Generate cumulative release notes from the previous Stable tag to the policy-selected source commit. Later Candidates
   keep the cumulative upgrade notes and add validation-relevant changes since the previous Candidate when useful. Do
   not derive notes from unrelated current `HEAD` changes.
3. Run `bun run release:candidate --tag <candidate-tag> --dry-run`. Inspect the source branch, source commit, target
   tag, and planned remote changes.
4. Confirm the branch and tag push. The tag remains a retryable release attempt until its GitHub Release is created.
5. Run `bun run release:candidate --tag <candidate-tag>`.
6. Run `bun run release:mac-runner --parallel` to start the default Mac Studio self-hosted runners for all four
   Candidate macOS ARM64 jobs: `unix-checks` (`source` and `package`), `native-package-check` (`darwin-arm64`), and
   `homebrew-check`. To use [GitHub-hosted runners for this release only](#on-demand-macos-release-runner), cancel
   the tag-triggered `release-gate` run first, then dispatch `release.yml` with the Candidate tag and
   `macos_runner=github-hosted`.
7. Wait for the release workflow to publish the prerelease assets.
8. Edit the published Candidate release with the curated temporary notes and verify they landed.

After RC1, open the pushed branch for release fixes without changing its source:

```bash
git fetch origin release/vX.Y.Z
git switch --create release/vX.Y.Z --track origin/release/vX.Y.Z
```

If that local branch already exists, switch to it and verify it against `origin` instead of recreating it. After each
pushed fix, merge the Release Branch into `main`, resolve conflicts without dropping the fix, push `main`, and verify
that the fix commit is on remote `main` before creating the next Candidate. Keep the Release Branch while Candidates are
active. After Stable publication, CI integrates its final tip into `main` and deletes the remote branch as described below.

## Candidate promotion

1. Select the Candidate tag to promote.
2. Verify the Candidate GitHub release is published as a prerelease and includes every expected wld asset.
3. Generate Stable release notes cumulative from the previous Stable. Remove Candidate-specific warnings, but do not
   treat promotion as an empty release merely because the source commit is unchanged from the Candidate.
4. Run `bun run release:promote --candidate <candidate-tag> --dry-run` and inspect the Candidate source commit and
   target Stable tag.
5. Confirm the tag push. The tag becomes immutable when its GitHub Release is created.
6. Run `bun run release:promote --candidate <candidate-tag>`.
7. Run `bun run release:mac-runner --count 5 --parallel` to start the default Mac Studio self-hosted runners for all
   five Stable macOS ARM64 jobs: the four Candidate jobs plus `homebrew-package`. To use
   [GitHub-hosted runners for this release only](#on-demand-macos-release-runner), cancel the tag-triggered
   `release-gate` run first, then dispatch `release.yml` with the Stable tag and `macos_runner=github-hosted`.
8. Wait for the Stable release workflow to publish the binaries and qualified docs archive, deploy the
   manual from `docs/stable`, and integrate the Release Branch into `main`.
9. Edit the published Stable release with the curated temporary notes and verify they landed.
10. CI merges the final remote Release Branch tip into `main`, verifies its ancestry on remote `main`, and deletes the
    remote Release Branch. A missing branch is a successful skip. Local branches and worktrees are not changed by CI;
    remove a local Release Branch only after verifying that its tip is on remote `main`. If integration conflicts,
    follow the recovery steps below without moving the Stable tag.

Promotion creates a Stable tag at the Candidate tag's peeled commit. The Stable tag annotation may include
`Promoted-From: <candidate-tag>` and must not persist a separate source commit field. The Release Branch may have
advanced past the promoted Candidate; merging its tip into `main` does not change the immutable Stable tag.

## Direct Stable creation

Direct Stable is an exceptional path. Use it only when explicitly chosen and appropriate for the risk of the change. It
uses the confirmed `HEAD` commit, then follows the same tag workflow, GitHub Actions qualification, and post-publication
notes-editing rules. It does not create or use a Release Branch.

After pushing the tag, run `bun run release:mac-runner --count 5 --parallel` to start the default Mac Studio self-hosted
runners for all five Stable macOS ARM64 jobs: the four Candidate jobs plus `homebrew-package`. To use
[GitHub-hosted runners for this release only](#on-demand-macos-release-runner), cancel the tag-triggered `release-gate`
run first, then dispatch `release.yml` with the Stable tag and `macos_runner=github-hosted`.

## Homebrew tap publication

The macOS Homebrew tap is published from immutable Stable release assets. Candidate releases never update Stable package
output.

Before creating a Candidate or Stable GitHub Release, the workflow runs
Homebrew audit, install, test, upgrade, uninstall, and ownership checks on macOS. Homebrew uses a temporary local asset
server and test-only formulas; Candidate formulas are never published to the Stable tap. Stable credential checks also
run before release creation. The upload set is flat, has unique expected names, and passes checksum validation. Root
build files such as `package.json` are not release assets.

After Stable asset publication succeeds, the release workflow:

1. Checks out `RunWield/homebrew-tap` and records its revision.
2. Copies package files to a separate disposable check tree, then refreshes only `wld` from published release assets.
3. Runs the complete package check on macOS, including the installed Mnemoteca version against `mnemotecaTag`.
4. Uploads the verified `runwield-homebrew-tap-<tag>` recovery artifact without Git metadata or credentials.
5. Applies only `Formula/wld.rb` and the manifest's `wldTag`, `testOnly`, and `generatedAt` changes to the original
   publication checkout. It verifies that Mnemoteca formula bytes and all other manifest values match the checked base.
6. Pushes normally. A concurrent tap update rejects publication; no force-push, rebase, or automatic conflict resolution
   replaces the independently released package.

The `HOMEBREW_TAP_TOKEN` repository secret must contain a GitHub token with write access to `RunWield/homebrew-tap`.
Publication stops if the credential is absent or any package check fails. To reproduce the check on disposable macOS
infrastructure, use the following commands. Do not replace your working Homebrew tap or installed packages to run this check:

```bash
git clone https://github.com/RunWield/homebrew-tap.git /tmp/runwield-tap-base
mkdir /tmp/runwield-tap-check
cp -R /tmp/runwield-tap-base/Formula /tmp/runwield-tap-base/README.md \
  /tmp/runwield-tap-base/runwield-homebrew-package.json /tmp/runwield-tap-check/
bun run package:homebrew --wld-tag vX.Y.Z --output /tmp/runwield-tap-check
bun run package:homebrew:check --tap /tmp/runwield-tap-check
```

The checked formula installs metadata beside `libexec/wld`; a Homebrew-owned `wld update` prints
`brew upgrade gandazgul/tap/wld` and must not run `install.sh`.

Normal RunWield releases never read the local Mnemoteca input pin or download dependency assets during formula
rendering. Single-package refresh preserves the other package and unrelated tap files. The checker stages and commits
its input tree, so never run it on the publication checkout or the owner's installed tap.

A concurrent tap update requires a fresh snapshot and full qualification against the immutable released assets.
Repository concurrency groups do not serialize Mnemoteca's separate release workflow. A recovery artifact is evidence,
not permission to copy an old whole manifest onto a newer tap. Source prevention and the issue #466 public dependency
repair are separate outcomes; never downgrade a dependency that is already newer.

Explicit two-package preparation remains available for an intentional replacement tree:

```bash
bun run package:homebrew --wld-tag vX.Y.Z --mnemoteca-tag vA.B.C --output /tmp/new-runwield-tap
```

The manual preparation workflow requires either tag or both, with no default dependency tag. Single-package preparation
clones the existing tap. Its archives contain package files only, not `.git` or checkout credentials.

`mnemoteca` can be refreshed independently by omitting `--wld-tag` and passing a new `--mnemoteca-tag` against an
existing tap tree. Supplying both tags explicitly rebuilds both packages for preparation, not ordinary RunWield releases.
First update `packaging/homebrew/tested-dependencies.json` with the verified macOS URLs, SHA-256
values, license, homepage, and tested helper versions. Base URL overrides require `--test-only`; publishable output must
point at immutable GitHub release URLs. Formula installation does not run Mnemoteca model setup or
`agent-browser install`; those remain first-use operations.

For recovery, dispatch `release-gate` from a default-branch revision that contains the packaging fix, with the existing
release tag. Do not rerun an old workflow job that hardcodes Mnemoteca v0.3.3. Published asset bytes and tags stay unchanged.
Before repairing a dependency rollback in the public tap, confirm the corrected workflow is active and no old publication
job remains in flight. Verify the dependency archives against release checksums and asset digests, run the full macOS
check on a disposable copy, then publish only its formula and owned manifest fields. Fetch the public tap to confirm the
repair and that wld is unchanged. A local repair or recovery artifact is not confirmed publication.

## Windows ZIP and WinGet preparation

Windows release builds, ZIP publication, native source and package checks, WinGet manifest preparation, and
WinGet submission are paused until the owner directs their restoration. The retained packaging commands and manual
Windows diagnostic workflows do not run as part of release qualification. Manual Windows check workflows are disabled.
Existing published Windows files remain immutable and can still be verified during release recovery. New releases do
not include Windows files or require Windows credentials. Do not submit WinGet PRs during release recovery.

The packaging source remains available for later reactivation. Before restoring public WinGet submission, follow
`docs/winget-first-release.md` and qualify the Windows binaries and bundled helpers again.

## CI tiers

`bun run ci` runs static checks and source tests on the local machine. It does not launch platform or container jobs.
`pr-gate` and `release-gate` each run static checks and four Ubuntu source test shards. Their `ci` job requires the
static checks and all four shards to pass. Only `release-gate` runs the release platform and container jobs.

`release-gate` owns broad platform coverage after the Candidate or Stable tag is created. Its internal
`release-unix.yml`, `release-windows.yml`, and `release-containers.yml` workflows are reusable and also support manual
diagnostics at the selected workflow revision. Windows checks are paused.
Linux and macOS source checks install the latest Stable Mnemoteca with `scripts/install-ci-mnemoteca.sh`.
The script verifies the platform archive against the release checksum file. It installs ONNX Runtime 1.23.1
native libraries from Microsoft's PyPI wheels, verifies their SHA-256 hashes against the versioned PyPI metadata,
and runs `mnemoteca setup` before tests. This avoids the unavailable GitHub runtime archives without replacing
Mnemoteca or skipping its model setup and integration checks.
These checks use real Work Record indexing, not a placeholder command.
Manual diagnostics use a synthetic Candidate identity; release calls pass the real version and resolved product SHA.
No new mandatory pre-tag check is introduced. Product fixes belong on the Release Branch and are later explicitly
forward-ported to `main` under the release policy above.

### On-demand macOS release runner

The Mac Studio (`10.1.1.6`) is the default for macOS ARM64 jobs in `release.yml` and `release-unix.yml`. Both select
`[self-hosted, macOS, ARM64, runwield-release]`. No runner daemon runs at idle. After pushing a release tag, run the
command for that release:

| Release | Slots | Command |
| --- | --- | --- |
| Candidate | 4 | `bun run release:mac-runner --parallel` |
| Stable (promotion or direct) | 5 | `bun run release:mac-runner --count 5 --parallel` |

Use `macos_runner=github-hosted` for one release only when away from `10.1.1.6` or when the operator explicitly requests
it. Cancel the tag-triggered `release-gate` run for the release tag before dispatching the replacement. Both runs share
`concurrency.group: release-<tag>` with `cancel-in-progress: false`, so the replacement waits behind the original run
until the original ends. Use the Candidate tag for a Candidate release or the Stable tag for a Stable release:

```bash
gh workflow run release.yml -f tag=<tag> -f macos_runner=github-hosted
```

The Mac runner command mints one-time GitHub runner registration tokens via `gh` and sends each token over SSH stdin
to `~/runwield-runner/run-ephemeral.sh` on the Mac Studio. Each disposable Tart VM (`runwield-macos-base`, 8 CPUs,
16 GB RAM) uses Softnet (`--net-softnet`) for LAN isolation, runs one job (`--ephemeral`), then shuts down. The runner
script deletes the clone. `--parallel` runs up to two VMs at a time. Enable passwordless Softnet privilege setup once
on the host:

```bash
sudo chown root:wheel "$(realpath "$(which softnet)")"
sudo chmod u+s "$(realpath "$(which softnet)")"
```

Keep `pr-gate` strictly on GitHub-hosted runners and keep **Settings → Actions → General → Fork pull request workflows** set to **Require approval for all outside collaborators** (`all_external_contributors` in the repository API) so untrusted pull requests cannot target temporary runners. Before starting `./run.sh`, `~/runwield-runner/run-ephemeral.sh` also installs `~/runwield-runner/job-started-hook.sh` into each ephemeral VM at `/usr/local/libexec/runwield-job-started.sh` (`ACTIONS_RUNNER_HOOK_JOB_STARTED`), rejecting any job other than `push` on `refs/tags/v*` or `workflow_dispatch` for `release.yml` or `release-unix.yml` inside the target repository.

To run a no-tag end-to-end smoke test of the Mac Studio runner from `main`:

```bash
gh workflow run release-unix.yml --ref main
bun run release:mac-runner --count 2
```

For standalone Unix diagnostics on GitHub-hosted runners, dispatch `release-unix.yml` with `-f macos_runner=github-hosted`.

## GitHub workflow ownership

The tag-triggered workflow owns release qualification, builds, GitHub release creation, asset upload, native Unix archive
checks, Candidate and Stable Homebrew validation, and Stable-only tap publication. Windows and WinGet release
operations are disabled until further owner notice. Local release commands validate release
metadata, create and push tags, and monitor that workflow. They must not require local qualification and must not call
`gh release create`, `gh release edit`, `glab release create`, or `glab release edit`.

Manual dispatch with an existing tag supports the [one-release runner fallback](#on-demand-macos-release-runner) and
recovery without moving the tag. For example, a workflow-only fix on the default branch can retry the existing tagged
source after a GitHub Release has made the tag immutable. In this mode, the source-quality job runs from the selected
workflow revision, while metadata validation, release qualification, builds, and publication use the
existing tag, resolved once to its peeled commit SHA. Reusable platform checks also use that product SHA. Native archive checks compare against the selected product's
Bun pin, not the recovery tooling's pin. Recovery packaging tools come from the workflow revision, not from a changed product source. If a GitHub
Release exists, recovery skips compilation and asset publication. It downloads the existing assets and checks their
completeness, archive checksums, combined checksum file, and GitHub SHA-256 digests before resuming package checks and
publication. It never replaces published files. Missing or inconsistent assets stop recovery for inspection; restore
missing original bytes from retained build artifacts, not a new build. Legacy incidental assets are left intact but are
not packaging inputs. If no Release exists, recovery builds and qualifies the tagged source normally. Never use manual
recovery to bypass a genuine failure in tagged product source. An explicit owner change to the supported release
platforms can remove a platform and its checks during recovery. The remaining platforms must still pass every required
gate; the tagged product commit stays unchanged. Once a GitHub Release exists, never move its tag to
include a later fix.

After CI publishes a release, Operator edits the release notes from the curated temporary notes file. A release is not
complete until this notes edit is verified. If assets are published but notes editing fails, report the release as
recoverably incomplete and retry with:

```bash
gh release edit <tag> --notes-file <notes-file>
```

## Connect plugin versions

Core stores the Claude Code and Codex packages in `plugins/claude` and `plugins/codex`. The
[public marketplace](https://github.com/RunWield/plugins) packages these files from stable Core tags and also supports
historical tags with the previous layout.

Bump `version` in `plugins/claude/.claude-plugin/plugin.json` whenever plugin files change. Claude Code
caches plugins by version. Bump `adapterContract` in `runwield-adapter.json` only when Core and the plugin can no
longer use the same protocol; update Core's supported contracts and guidance in the same change.

Add tested host versions to the Core Compatibility Matrix only with passing live acceptance results. Keep each saved
result's source identity and disclosed limits. Do not treat a headless permissions-bypassed run as default-permissions
proof. Update the [Claude guide](user-documentation/connect-claude-code.md) with the matrix.

## Stable documentation publication

Stable docs are qualified release artifacts. Before publication, `docs-artifact` prepares one documentation commit,
builds and checks its Starlight site, and produces `runwield-docs-<tag>.tar.gz` and its `.sha256`. The checked release
upload set includes both files; `SHA256SUMS` includes the archive. A failed docs gate blocks Stable publication.
Candidates never build or publish docs assets, change `docs/stable`, or deploy the manual.

`docs/stable` gains exactly one merge commit per Stable release. Its first parent is the peeled Stable tag commit, not
a later Release Branch tip. Its second parent is the previous docs tip. The committed `docs-site/release.json` records
the Stable version, release URL, and peeled product commit in `sourceRef`. The archive records the prepared docs commit
instead. Retries reuse the existing publication commit and never force-push `docs/stable`.

After Stable asset publication, CI pushes the prepared commit without force and dispatches `docs.yml` from
`docs/stable` with `actions: write`. CI waits for that deployment. Pages checks the allowed branch ref, not a tag ref;
no environment settings change is required. Deployment verifies the latest Stable version, source commit, checksums,
and published GitHub SHA-256 digests, then deploys the archive's exact bytes without rebuilding.

Documentation corrections can publish from `docs/stable` without creating or moving a product tag. Keep those changes to
the public guide allowlist and docs-site tooling, then forward-port them to `main`. A later Stable merge must preserve
them. If a correction arrives while a release is building, CI reconciles on the new docs tip without force. An archive
whose docs commit no longer matches that tip is not deployed; the correction path builds the current tip with frozen
default-branch tooling instead. Legacy Stable releases without a docs asset use the same correction build path.
If a merge conflicts, repair the named documentation files and retry; do not reset the branch or overwrite the live
manual. A product hotfix still uses the ordinary Candidate/Stable or direct Stable patch process above.

Use this command to retry deployment of the latest Stable manual. It does not merge or push the release again:

```bash
gh workflow run docs.yml --ref docs/stable -f tag=<stable-tag>
```

For a new repository without `docs/stable`, the reconciliation script retains its one-time bootstrap mode:
`bash scripts/reconcile-docs-branch.sh <stable-tag> true <reviewed-site-support-commit>`. Run it in a disposable checkout,
review and push the printed commit to `docs/stable`, then dispatch deployment from that branch. The deployed site
already has its Pages and DNS configuration. An older tag, an API failure, a failed build, or a rejected non-fast-forward
push must leave the current Pages deployment unchanged.

## Remote SSH package gate

For unpublished releases, the Linux x64 and ARM64 `native-package-check` legs run `scripts/check-remote-ssh-package.ts`
against the candidate release archives before publication. Published-release recovery keeps the existing native
identity checks but does not retroactively require private remote helpers from immutable historical binaries. Each SSH check uses a disposable account, network-isolated loopback OpenSSH, real SSHFS, and a synthetic
provider. The second model request must contain a remote-only sentinel read by the real tool. The gate checks one
laptop-owned Session, no saved server transcript, private helpers and MIT notices, and normal process/mount cleanup.
Missing FUSE fails the gate; it is not optional. The shared fixture uses `/tmp` so the disposable server account can
traverse its ancestors. Only runner-owned diagnostic logs and results are uploaded, not account homes or SSH keys.
Evidence is retained as `remote-ssh-<asset>-<attempt>` workflow artifacts.

For local Linux qualification with passwordless sudo:

```sh
bun run install:locked
bun scripts/check-remote-ssh-package.ts release-upload vMAJOR.MINOR.PATCH-rc.1
```

The gate installs system `openssh-server`, `sshfs`, `fuse3`, and `python3` packages. Run it only on a qualification
machine. Normal remote connections do not install packages. Servers need glibc Linux x86-64 or ARM64, usable
`/dev/fuse`, and OpenSSH terminal allocation plus TCP and Unix-socket forwarding. The launcher checks OS, CPU, and
prerequisites before downloads or transfers and supplies `cymbal` and `ketch` privately. Verified archives and notices
stay in laptop `~/.cache/runwield/remote/`; server runtime/helper entries stay in `~/.cache/runwield/runtime/` and
`~/.cache/runwield/helpers/`. A warm laptop cache supports reconnect and empty-server setup without GitHub access.

To qualify a pushed branch without publication:

```sh
gh workflow run release.yml --ref epic/remote-ssh-development -f qualification_only=true
```

Omit `tag`. This mode builds `v0.0.0-rc.1` bytes from the selected branch commit, runs native package checks, and blocks
release publication, package publication, documentation publication, and release-branch integration. It skips the full
source and other release checks that normal publication requires. Recovery mode requires an immutable release `tag`.
Deliver the changed workflow before dispatch, then compare Linux job durations and total qualification wall time with
the previous release run. Live platform/provider qualification belongs to child 13, not this smoke check.

## Recovery

- **Initial atomic branch-and-tag push failed**: the local tag remains. Inspect the remote branch and tag because a
  transport failure can be reported after the server accepts the push. The atomic push guarantees that its two remote
  ref updates were both accepted or both rejected. Delete only an unpublished local tag, then rerun. Never replace the
  atomic push with two separate pushes.
- **Local tag created but not pushed**: delete the local tag after confirming no remote tag exists, repair the issue,
  and rerun the command.
- **Remote tag pushed, workflow failed, and no GitHub Release exists**: the tag is mutable. For a branch-based series,
  apply and push the correction to its Release Branch first. After confirming release absence, delete the remote and
  local tag and reuse the same Candidate number at the corrected pushed branch tip. Prefer the immediate next fix
  commit. If the user directs another allowed target, state any concern once; if they confirm, recheck release absence
  and comply. Never fall back to current `HEAD` automatically.
- **GitHub Release exists**: the tag is immutable, including when qualification, asset upload, or notes editing later
  fails. Keep the tag at its original commit and recover the existing release. If a workflow fix is required, dispatch
  `release-gate` manually with that tag after the recovery commit reaches the default branch.
- **Candidate published but should not be promoted**: leave it as a prerelease and publish a later Candidate tag.
- **Stable docs deployment failed**: keep the published assets and immutable tag. Retry with
  `gh workflow run docs.yml --ref docs/stable -f tag=<stable-tag>` and verify the live manual. A retry adds no docs commit.
- **Release Branch integration failed**: the release remains published and the Release Branch stays. Resolve conflicts
  without losing its fixes, then verify ancestry before deletion:

    ```bash
    git fetch origin main release/vX.Y.Z
    git switch main
    git merge --no-ff origin/release/vX.Y.Z
    # Resolve conflicts, commit the merge, and push main.
    git push origin main
    git fetch origin main release/vX.Y.Z
    git merge-base --is-ancestor origin/release/vX.Y.Z origin/main
    # Only after the ancestry check succeeds:
    git push origin --delete release/vX.Y.Z
    ```

- **Assets published but notes pending**: do not recreate the release. Retry the notes edit and verify the published
  notes.

The workflow lets all four source test shards finish even if one fails. It retains available failure logs, per-file
timing data, and JUnit results as artifacts. A timeout fails the gate; it does not trigger an automatic retry or a
reduced check.

## Verification expectations

- RC1's tag and new Release Branch identify the same source commit.
- A later Candidate identifies the pushed Release Branch tip selected during preflight, includes its pushed fixes, and
  excludes unrelated later `main` changes.
- Candidate binaries report the Candidate identity, for example `runwield v0.8.12-rc.1 (...)`.
- Promoted Stable binaries report the Stable identity, for example `runwield v0.8.12 (...)`.
- Candidate and promoted Stable tags peel to the same source commit.
- Candidate publication leaves GitHub latest on the prior Stable.
- Every pushed Release Branch fix is on remote `main` before the next Candidate is created.
- After Stable publication, CI verifies the final Release Branch tip is on remote `main` before remote branch deletion.
- The docs archive is a Stable release asset and deployment runs from `docs/stable`, never from the tag ref.
- A retried Stable publication adds no commit to `docs/stable`; independent corrections stay in the next manual.
- Local branches, index, working-tree changes, and untracked files remain untouched by the release command and CI.
  Local branch cleanup remains a separate operator step.

## License transition at v0.14.0

The v0.14 release line uses MIT, including candidates. Both Unix archive formats include the source `LICENSE`;
publication rejects a new MIT archive whose license is missing or differs from that source. Earlier tagged releases retain their shipped license. Homebrew
and WinGet generation preserve the pre-v0.14 license metadata when recovering those releases. Bundled dependencies
retain their own license notices.

For the v0.14.0 launch, publish and verify the Stable assets and release-aligned manual before deploying the website
announcement. Update the pending ACP registry entry only with published URLs, matching checksums, and MIT metadata.
Do not advertise paused platform packages as available.
