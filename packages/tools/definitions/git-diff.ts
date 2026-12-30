import { Type } from "typebox";
import { GIT_TOOL_NAMESPACE } from "./git-status.ts";

const scopes = ["unstaged", "staged", "all", "range"] as const;

export const GIT_DIFF_TOOL_NAME = "git_diff";
export const DEFAULT_DIFF_CONTEXT_LINES = 3;
export const MAX_DIFF_CONTEXT_LINES = 20;
export const MIN_DIFF_PATCH_MAX_BYTES = 256;
export const DEFAULT_DIFF_PATCH_MAX_BYTES = 32 * 1024;
export const MAX_DIFF_PATCH_MAX_BYTES = 64 * 1024;

const PARAMETERS = Type.Object(
    {
        scope: Type.Optional(
            Type.Enum(scopes, {
                description:
                    "Default: unstaged. 'all' compares index and worktree with HEAD (empty tree if unborn); 'range' requires target.",
            }),
        ),
        target: Type.Optional(
            Type.String({
                minLength: 1,
                description: "For scope 'range' only: commit, ref, 'a..b', or 'a...b'.",
            }),
        ),
        mode: Type.Optional(
            Type.Enum(["summary", "patch"], {
                description: "'summary' (default): file stats. 'patch': paged unified diff.",
            }),
        ),
        paths: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
                description: "In patch mode, matching paths bypass default generated-file exclusions.",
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

const scopeFields = { scope: Type.Enum(scopes), target: Type.Optional(Type.String()) };
const nullableNumber = Type.Union([Type.Number(), Type.Null()]);
const outputVariants = [
    Type.Object({
        ...scopeFields,
        mode: Type.Literal("summary"),
        files: Type.Array(
            Type.Object(
                {
                    path: Type.String(),
                    status: Type.Enum(["added", "modified", "deleted", "renamed", "copied", "typechange", "unmerged"]),
                    oldPath: Type.Optional(Type.String()),
                    added: nullableNumber,
                    deleted: nullableNumber,
                    binary: Type.Boolean(),
                },
                { title: "GitDiffFile" },
            ),
        ),
        totals: Type.Object({
            files: Type.Number(),
            added: Type.Number(),
            deleted: Type.Number(),
            binaryFiles: Type.Number(),
        }),
    }),
    Type.Object({
        ...scopeFields,
        mode: Type.Literal("patch"),
        patch: Type.String(),
        truncated: Type.Boolean(),
        totalBytes: Type.Number(),
        offsetBytes: Type.Number(),
        returnedBytes: Type.Number(),
        nextOffsetBytes: nullableNumber,
        skippedGenerated: Type.Array(Type.String()),
        excluded: Type.Array(Type.String()),
        omittedFiles: Type.Array(Type.String()),
        captureTruncated: Type.Boolean(),
    }),
] as const;

// MCP requires an object at the root even when each branch already is one.
const outputSchema = Type.Union([...outputVariants], { type: "object" });

export const gitDiffDefinition = {
    codemodeExposure: "conditional",
    namespace: GIT_TOOL_NAMESPACE,
    outputSchema,
    name: GIT_DIFF_TOOL_NAME,
    label: "Git Diff",
    description:
        "Inspect a deterministic Git diff in the Session checkout. Patch mode skips common generated files unless requested.",
    promptSnippet:
        "git_diff({ scope?, target?, mode?, paths?, exclude?, includeGenerated?, contextLines?, offsetBytes?, maxBytes? }): Inspect Git diff summary JSON or paged patch.",
    parameters: PARAMETERS,
} as const;
