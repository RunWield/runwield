import { Type } from "typebox";

export const GIT_DIFF_TOOL_NAME = "git_diff";
export const DEFAULT_DIFF_CONTEXT_LINES = 3;
export const MAX_DIFF_CONTEXT_LINES = 20;
export const MIN_DIFF_PATCH_MAX_BYTES = 256;
export const DEFAULT_DIFF_PATCH_MAX_BYTES = 32 * 1024;
export const MAX_DIFF_PATCH_MAX_BYTES = 64 * 1024;

const PARAMETERS = Type.Object(
    {
        scope: Type.Optional(
            Type.Enum(["unstaged", "staged", "all", "range"], {
                description:
                    "Diff scope: 'unstaged' (default), 'staged', 'all' (index + worktree vs HEAD, or empty tree on unborn branch), or 'range' (requires target).",
            }),
        ),
        target: Type.Optional(
            Type.String({
                minLength: 1,
                description:
                    "Required only when scope is 'range'. Accepts a commit, ref, 'a..b', or 'a...b'. Rejected for other scopes.",
            }),
        ),
        mode: Type.Optional(
            Type.Enum(["summary", "patch"], {
                description:
                    "Output mode: 'summary' (default, compact JSON numstat + name-status) or 'patch' (bounded unified diff).",
            }),
        ),
        paths: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
                description:
                    "Optional pathspecs to include. In patch mode, matching paths bypass default generated-file exclusions.",
            }),
        ),
        exclude: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
                description: "Optional path or glob patterns to exclude in patch mode. Always applies.",
            }),
        ),
        includeGenerated: Type.Optional(
            Type.Boolean({
                description: "Include default generated/lockfile paths in patch mode. Default: false.",
            }),
        ),
        contextLines: Type.Optional(
            Type.Integer({
                minimum: 0,
                maximum: MAX_DIFF_CONTEXT_LINES,
                description: `Unified diff context lines in patch mode. Default: ${DEFAULT_DIFF_CONTEXT_LINES}. Max: ${MAX_DIFF_CONTEXT_LINES}.`,
            }),
        ),
        offsetBytes: Type.Optional(
            Type.Integer({
                minimum: 0,
                description: "UTF-8 byte offset into the patch output for paging. Default: 0.",
            }),
        ),
        maxBytes: Type.Optional(
            Type.Integer({
                minimum: MIN_DIFF_PATCH_MAX_BYTES,
                maximum: MAX_DIFF_PATCH_MAX_BYTES,
                description: `Maximum UTF-8 bytes of patch content to return per page. Default: ${DEFAULT_DIFF_PATCH_MAX_BYTES}. Range: ${MIN_DIFF_PATCH_MAX_BYTES}..${MAX_DIFF_PATCH_MAX_BYTES}.`,
            }),
        ),
    },
    { additionalProperties: false },
);

export const gitDiffDefinition = {
    name: GIT_DIFF_TOOL_NAME,
    label: "Git Diff",
    description:
        "Read-only deterministic Git diff. Use mode 'summary' (default) for compact JSON file stats, or 'patch' for bounded, paged unified diff output that skips common lockfiles/generated artifacts unless overridden. Runs against the Session cwd with deterministic diff flags.",
    promptSnippet:
        "git_diff({ scope?, target?, mode?, paths?, exclude?, includeGenerated?, contextLines?, offsetBytes?, maxBytes? }): Inspect Git diff summary JSON or paged patch.",
    parameters: PARAMETERS,
} as const;
