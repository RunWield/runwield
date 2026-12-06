# Runtime installation and helper availability

Resources owns installed package metadata, process-local helper discovery, and binary availability. Native callers use
two entries. Reading metadata only loads Node filesystem, path, and process APIs. The availability entry uses
Resources' foreground process capture to probe helpers.

## Installation metadata and bundled helpers

`@runwield/resources/runtime-install` exports `RunWieldPackageInstall` with schema version `1`, package manager
(`homebrew` or `winget`), package identifier, update and repair commands, installation directory, and an optional
version.

- `readRunWieldPackageInstallSync(execPath?)` reads `runwield-install.json` beside the real executable, so symlinked
  launchers use the metadata at their target. If the executable cannot be resolved, it checks beside the supplied
  path. It resolves relative installation directories from the metadata file and returns `null` for missing, invalid,
  or unreadable metadata. With no argument it uses the current executable.
- `exposeBundledHelpersSync(execPath?)` requires regular files for Mnemoteca, Cymbal, Ketch, and agent-browser under
  `runtime/helpers` in the declared installation directory. On Windows it checks their `.exe` names and uses the
  existing case of the `Path` key when present. It prepends the directory to the current process's search path so
  children launched afterward inherit it, preserving the existing entries in order. It returns the directory or
  `null` if package metadata or any bundled helper is missing.

The CLI exposes bundled helpers on ordinary startup and skips exposure for `wld remote` and its private entry
points. The update command and TUI footer read the installed update command. Homebrew and Windows packaging scripts
use the same TypeScript metadata record.

## Binary availability

`@runwield/resources/runtime-binaries` probes helpers with `--help` in the process working directory. A probe
succeeds when the command exits with status zero.

- `requireRuntimeBinary(binary)` accepts `mnemoteca`, `cymbal`, or `ketch`. It reuses the previous result for that
  helper while `PATH` is unchanged. On failure it reports the missing binary and the installed package's repair
  command, or the shell installer for a standalone installation.
- `hasSnipBinary()` probes optional Snip on each call and returns a boolean. The TUI uses the result for its startup
  summary, and native Session setup uses it when deciding whether to enable Snip.

Callers choose which helpers they need. Session and TUI startup keep the existing Mnemoteca skip when remote personal
resources are active. The sleep command uses the same Mnemoteca check for local memory maintenance.

[Installation entry](../../../packages/resources/runtime-install.ts) ·
[Availability entry](../../../packages/resources/runtime-binaries.ts) ·
[CLI startup](../../../apps/cli/cli.ts) ·
[Native Session startup](../../../packages/session-runtime/native-session.ts) ·
[Package boundary check](../../../scripts/check-package-boundaries.ts)
