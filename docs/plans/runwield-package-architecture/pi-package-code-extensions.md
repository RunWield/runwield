# Installed Pi code extensions

Native hosts import `packageCodeExtensions` from `@runwield/pi-ai/package-resources`. It uses Pi's
`ResolvedResource` records, exported from the same entry, with the resource path, enabled status, and metadata.
Discovery reads manifests and returns records. The native Session controls loading, and the `wld install` command
controls whether new package extensions can be enabled.

| Method                        | Behavior                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filterCompatible(resources)` | Keeps enabled records whose origin is a package, in input order. Reads `package.json` from the resource metadata's `baseDir` if a manifest exists there. Otherwise it walks up from the extension's directory to the nearest manifest. Only `pi.wld.compatible: true`, `extensionApi: 1`, and `kind: "code-extension"` together qualify. |
| `resolveInstalled(options?)`  | Resolves Pi's existing Project and user package sources and filters, skips missing packages, and applies `filterCompatible` to the discovered extensions.                                                                                                                                                                                |

`WldExtensionResourceOptions` accepts `cwd` for Pi's Project resource resolution, `agentDir` for personal resources,
and `settingsManager` for the settings used during resolution. Defaults are the process working directory,
RunWield's global settings directory, and the current RunWield settings manager. A caller-supplied `cwd` changes Pi's
resource resolution while the default settings manager retains its existing Project selection.

The install command uses the filter first for candidates from the requested source and again to count enabled extensions
in its success summary. For a new package it saves a disabled extension filter before asking for consent.
The manifest declaration is the author's compatibility claim. The [Core PRD](../../prd/runwield-core-prd.md#theme-selection)
owns the consent behavior. The [metrics exporter contract](langfuse-exporter.md) has its own discovery and authorization.
[Passive prompt discovery](session-native-commands.md) follows the separate prompt resource policy. Managed SSH retains
its existing native code restrictions. The Workspace browser uses native host operations for resource settings.

[Package resources](../../../packages/pi-ai/package-resources.ts) ·
[Native Session](../../../packages/session-runtime/native-session.ts) ·
[Install command](../../../apps/cli/cmd/install/index.ts) ·
[Package boundary check](../../../scripts/check-package-boundaries.ts)
