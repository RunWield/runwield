# Troubleshooting

## A helper program is missing

RunWield needs `mnemoteca`, `cymbal`, and `agent-browser` on your `PATH`. Reinstall them the same way you installed
RunWield.

**Shell installer:** run it again. It restores missing helpers next to `wld` and keeps the ones you already have.

```bash
curl -fsSL https://raw.githubusercontent.com/gandazgul/runwield/main/install.sh | bash
```

If you installed to a custom folder, set the same `WLD_INSTALL_DIR` again. To replace a helper the installer put there,
delete it from that folder first.

**Homebrew:**

```bash
brew reinstall gandazgul/tap/wld
brew reinstall gandazgul/tap/mnemoteca
brew reinstall 1broseidon/tap/cymbal ketch agent-browser
```

If you need Mnemoteca data from an install made before it was renamed, run the official [Mnemoteca] installer before
installing RunWield.

## A saved Plan won't load

- Run `wld plans` to see Plan names.
- If you upgraded from 0.15.0, [import your committed Plans](workflows.md#upgrading-from-0150) first.
- Load a saved Plan with `wld load-plan <name-or-id>`.
- `/resume` is for Sessions, not Plans.
- If the Plan file was deleted or damaged while it was running in a worktree, load it by name. See
  [Plan recovery](workflows.md#plan-recovery).

## Merging stopped, or cleanup didn't finish

- Network failures are retried automatically. If retries run out, reconnect and run `wld load-plan <name>` again. Your
  validated commits stay on the work branch.
- A cleanup warning does not change a Verified result. RunWield shows the worktree path, branch, and reason when
  it keeps local work. Inspect the files and branches before deleting anything.
- Run `wld plans doctor` to list registered delivery leftovers without changing files. Run `wld plans doctor --repair`
  to remove safe leftovers. Repair skips Plans in use and respects `cleanupMergedWorktrees: false` for Plan
  worktrees and branches.

## An Agent isn't behaving as expected

- Check for Agent overrides in `.wld/agents/` in the project and in `~/.wld/agents/`. See
  [Customization](customization.md#agents).
- After changing settings, memories, prompt templates, Skills, models, or themes, run `/reload`.

[Mnemoteca]: https://github.com/gandazgul/mnemoteca
