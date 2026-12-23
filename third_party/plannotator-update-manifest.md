# Plannotator update manifest: v0.28.23+4 → v0.29.37

Record of the upstream diff, RunWield integration changes, and checks for this pin.

## Versions

| Item                          | Value                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| Old checkout                  | `7d06fcd8cd1913e03b5cbacbe40877001a5c8a42` (`v0.28.23-4-g7d06fcd8cd`, 2026-10-17)          |
| Old pin file                  | `762700fa031b0793884f8182fd791d822e766160` (stale: 818 commits behind the old checkout)    |
| Target tag                    | `v0.29.37` = `2c55b51744eac67bfffca05d92bee8306b835f09` (committed 2026-12-16 12:15 -0500) |
| Commits old → target          | 18252                                                                                      |
| Upstream `main` on 2026-12-16 | `6182c509f7`, about 1145 commits past the tag                                              |

## Upstream release process

- Releases are tag-driven: pushing a `v*` tag runs `.github/workflows/release.yml`.
- `release-eligibility` job: the tag commit must be on `main`, and the tag must match the version in the release manifests (`scripts/check-release-version.mjs`).
- A release requires the full "heavy" suite (unit, DOM, browser, Windows, connection, DAST) to pass on the tagged commit. PRs and pushes to `main` run no tests; the full suite runs on `main` every 3 hours.
- Release steps: `.agents/skills/release/SKILL.md` (release notes, version bump across package files, build, tag).
- Cadence: 271 tags in total. `v0.29.0` (2026-11-18) to `v0.29.37` (2026-12-16) is 38 tags in 28 days, often 2 or 3 a day.
- For this bump, the old checkout is an ancestor of `v0.29.37`, and `v0.29.37` is an ancestor of the fetched `main`. Future tag-to-tag bumps can use the same process. Check ancestry for each bump.
- Prefer a reviewed release tag over `main`: the release workflow gates publication on the tagged commit passing the heavy suite.

## RunWield surface that consumes Plannotator

Wiring (all must stay in sync with the checkout):

- `.gitmodules`, `third_party/plannotator-revision.txt`, `third_party/README.md`
- `package.json`: `@plannotator/core` = `file:third_party/plannotator/packages/core`; npm `@plannotator/atomic-editor` 0.9.0, `@plannotator/markdown-editor` 0.5.0, `@plannotator/web-highlighter` 0.8.2
- Aliases: `apps/workspace/astro.config.ts`, `apps/workspace/react/vite.config.ts`, `apps/workspace/tsconfig.json`, `tsconfig.json`, `tsconfig.bun.json`
- `scripts/build-metadata.ts` (+ test), `.containerignore`, `.dockerignore`
- CSS: `packages/browser-review/react/plannotator.css` (`@import "@plannotator/ui/theme.css"`, `@source` of `packages/ui`, `packages/review-editor`, `packages/guide-viewer`)
- `apps/workspace/react/plannotator-table-compat.ts` (replaces `@tanstack/react-table`)

Consumer files: `apps/plan-server/react/*`, `apps/workspace/react/*` (PlannotatorPlanBody, PlanHomeSurface, ReviewDevSurface, WorkspaceMarkdownEditor, WorkspacePlanDocument), `apps/workspace/integrations/review-collapse-state.ts`, `packages/browser-review/react/*`, `packages/browser-review/standalone/*`, `test-support/browser-review/*`.

## Upstream size of change in consumed packages (old → tag)

| Package                  | Files | + / − lines     |
| ------------------------ | ----- | --------------- |
| `packages/ui`            | 1151  | +162686 / −6925 |
| `packages/shared`        | 678   | +114658 / −8067 |
| `packages/core`          | 320   | +67635 / −991   |
| `packages/review-editor` | 549   | +58979 / −10518 |
| `packages/editor`        | 93    | +8565 / −3733   |
| `packages/ai`            | 36    | +4430 / −182    |
| `packages/guide-viewer`  | 26    | +3918 / −223    |

New upstream packages: `acp-client`, `diagrams`, `references`, `system`, `vendor-pierre-layouts`. Most growth is upstream's Inbox product.

## Directly imported upstream files

Removed at the tag (RunWield code must change):

- `packages/editor/directEdits.ts`: moved to `packages/shared/direct-edits.ts` (upstream commit `ea807a44c3`). Used by `packages/browser-review/react/plan-review-direct-edits.ts`.
- `packages/review-editor/components/SectionsPanel.tsx`: deleted. Used by `packages/browser-review/react/CodeReviewSurface.tsx`.

Unchanged: `ui/hooks/useScrollViewport.ts`, `ui/components/ToolbarButtons.tsx`, `ui/utils/storage.ts`, `ui/utils/planSave.ts`, `ui/utils/identity.ts`, `ui/utils/clipboard.ts`, `ui/hooks/useCodeFilePopout.ts`, `ui/components/ui/button.tsx`, `review-editor/utils/diffParser.ts`, `review-editor/edit/deriveSuggestions.ts`, `core/code-file.ts`, `core/feedback-templates.ts`.

Heavily changed (check props and behavior): `ui/utils/parser.ts` (+191/−763), `ui/components/Viewer.tsx` (+998/−108), `ui/components/AnnotationPanel.tsx` (+164/−381), `ui/components/CodeFilePopout.tsx` (+799/−48), `ui/components/CommentPopover.tsx` (+697/−38), `review-editor/components/AllFilesCodeView.tsx` (+2247/−378), `review-editor/components/FileTree.tsx` (+396/−285), `ui/theme.css` (+500/−31), `shared/pr-types.ts` (+258/−17).

Smaller changes: `ui/types.ts`, `ui/config/index.ts`, `ui/components/Tooltip.tsx`, `ThemeProvider.tsx`, `uiPreferences.ts`, `OverlayScrollArea.tsx`, `sidebar/SidebarContainer.tsx`, `RenderedMarkdown.tsx`, `quickLabels.ts`, `platform.ts`, `planDiffEngine.ts`, `plan-diff/PlanDiffViewer.tsx`, `MarkdownEditor.tsx`, `LocalLinkContext.tsx`, `KeyboardShortcuts.tsx`, `ExportModal.tsx`, `CompletionOverlay.tsx`, `AnnotationToolstrip.tsx`, `ActionMenu.tsx`, `shared/repo.ts`, `shared/pr-provider.ts`, `guide-viewer/{renderMarkdownProse,host,GuideView}.tsx`, `review-editor/utils/exportFeedback.ts`, `review-editor/components/ReviewSidebar.tsx`, `core/extract-code-paths.ts`.

## RunWield changes

- Pinned the submodule and `plannotator-revision.txt` to `v0.29.37`.
- Replaced the Files/Changes tabs with upstream’s Files panel. The menu groups by kind or Git status, or shows an ungrouped tree. Git status grouping appears when the review supplies status data. The main diff follows the sidebar order.
- Kept the Wide default in Plan Review while preserving saved choices. Upstream now loads and seeds display preferences through its config store.
- Updated the forge command adapter, direct-edit import, and Vite adapter that preserves diff collapse state. Standalone PR review still accepts GitHub and GitLab.
- Updated Pierre Diffs to 1.7.2, Pierre Trees to 1.0.0, the web highlighter to 0.8.2, and Pele to 1.13.0. The root lockfile uses upstream’s Pierre patches.

### Code Review wiring

- Folder Viewed uses the shared per-file state. Git status appears only for the captured comparison. The ordinary diff
  enables the upstream minimap, including change and comment marks, through the existing Auto/Always/Off preference.
- The guide uses upstream page-height files, chapter shortcuts, code-link reveals, Reviewed reconciliation, and prose
  annotations. RunWield keeps its chapter notes and keeps the guide mounted while a definition is open.
- Token and live Workspace review use the same revision-scoped Git readers for definitions, image bytes and semantic
  input. Image sizes and type checks come from upstream. SVG responses are sandboxed; the LFS reader verifies local
  objects and does not fetch them. A patch-only review does not read the current checkout for these features.
- The Workspace build uses `@pierre/diffs-semantic` only on the `AllFilesCodeView` path. The semantic worker is a lazy
  same-origin script with a matching Tree-sitter runtime and eleven grammar assets. Both shipped review hosts serve
  the files from `/_astro/`; each analysis loads only its grammar. The stock Pierre build still serves other readers.
- Forge submissions use native GitHub repository attachments and GitLab project Markdown uploads. Provider fixtures
  cover ownership, stale heads, upload failures, and retries that avoid repeating confirmed work. On disposable
  [GitHub PR #885](https://github.com/RunWield/runwield/pull/885), **Post comments** submitted a `COMMENTED` review
  with one picture in its body and a different picture in its file comment. Both pictures rendered in a signed-out
  browser. Live approval and a signed-in second reviewer were not checked. GitLab verification used provider fixtures.

### Dependency upgrades

RunWield’s manifests allow patch and minor upgrades for Pierre Diffs, Pierre Trees, Pele, Sem Jiff, and Diagrams. The frozen lock still selects the reviewed versions. `@pierre/diffs-semantic` names the separately reviewed `pierre-diffs-1.7.2-sem.12.tgz` from the pin. The stock Pierre Diffs patch and the semantic renderer are different artifacts.

Before upgrading Pierre, check that each required fix is in the new release or apply a matching reviewed patch. Update the pin and the version-specific patch keys together after review. If a release includes the fixes, update the compatibility check as part of that review. `submodules:check` rejects stock Pierre resolutions that do not match the pin and its patch keys. Recheck the semantic renderer separately.

- Updated browser test setup for the DOM APIs the new components use. The two viewed-state tests now check the upstream toggle button’s pressed state; they still check both preservation and reset after a review reload.

## Initial breaks at the new pin

`bun run check` (tsconfig.bun.json):

1. `packages/browser-review/standalone/forge-review.ts:21`: `PRRuntime.runCommand` is now `(cmd, args, options?: CommandOptions) => Promise<CommandResult>`; `runCommandWithInput` is now `(cmd, args, input, options?)` and optional. RunWield passes one `run(cmd, args, input?)` to both.
2. `packages/browser-review/standalone/review-target.ts:113,137`: `Platform` now includes `"forgejo"` (and `"bitbucket"`). `ForgejoPRRef` has no `projectPath`, and `ReviewPRRef` does not accept it.

`bun run workspace:check` (astro check):

3. `packages/browser-review/react/plan-review-direct-edits.ts:4`: `packages/editor/directEdits.ts` moved to `packages/shared/direct-edits.ts`. Same exports (`buildPlanEditPanelItem`, `DirectEditPanelItem`). Fix: change the import path.

`bun run workspace:build` (vite):

4. `packages/browser-review/react/CodeReviewSurface.tsx`: upstream deleted `SectionsPanel` in `d5b76e17e9`. The Files panel uses `FileTree` with `groupBy="status"` and `sinceBaseSections` instead.

## Verification

- Frozen install, Bun type check, Workspace type check, Workspace build, lint, and the local submodule pin check passed.
- The isolated test runner passed all 123 files in `packages/browser-review`, `apps/workspace`, `apps/plan-server`, and `test-support/browser-review`. No tests were added or removed. An earlier parallel run hit `ENOTSUP` copying a Git index in the Workspace Code Review reload test; the test passed on its own and in both subsequent full runs of this selection.
- Headed Chromium checked the Workspace fixtures at `http://127.0.0.1:5179/dev/workspace/code-review` and `http://localhost:5179/dev/workspace/plan-review`. Code Review showed all three grouping modes. Git status grouping survived reload, and selecting the staged `feedback.test.js` brought its diff to the top without a console error. Plan Review opened Wide on a fresh origin, and the front matter control opened the details without hiding approval.
