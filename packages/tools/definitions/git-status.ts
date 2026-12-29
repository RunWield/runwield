import { Type } from "typebox";

export const GIT_TOOL_NAMESPACE = { name: "git", description: "Inspect repository status and diffs." };

export const GIT_STATUS_TOOL_NAME = "git_status";
export const DEFAULT_MAX_UNTRACKED = 200;
export const MAX_UNTRACKED_LIMIT = 1000;

const PARAMETERS = Type.Object(
    {
        path: Type.Optional(
            Type.String({
                minLength: 1,
                description: "Optional repository-relative path or pathspec to filter status output.",
            }),
        ),
        includeUntracked: Type.Optional(
            Type.Boolean({
                description: "Include untracked files in the status result. Default: true.",
            }),
        ),
        maxUntracked: Type.Optional(
            Type.Integer({
                minimum: 0,
                maximum: MAX_UNTRACKED_LIMIT,
                description: `Maximum number of untracked file paths to return. Default: ${DEFAULT_MAX_UNTRACKED}. Max: ${MAX_UNTRACKED_LIMIT}.`,
            }),
        ),
    },
    { additionalProperties: false },
);

const nullableString = Type.Union([Type.String(), Type.Null()]);
const statusEntry = Type.Object(
    { path: Type.String(), status: Type.String(), oldPath: Type.Optional(Type.String()) },
    { title: "GitStatusEntry" },
);
const outputSchema = Type.Object({
    branch: nullableString,
    oid: nullableString,
    detached: Type.Boolean(),
    unborn: Type.Boolean(),
    upstream: nullableString,
    ahead: Type.Number(),
    behind: Type.Number(),
    operation: Type.Union([Type.Enum(["merge", "rebase", "cherry-pick", "revert", "bisect"]), Type.Null()]),
    clean: Type.Boolean(),
    conflicted: Type.Array(Type.String()),
    staged: Type.Array(statusEntry),
    unstaged: Type.Array(statusEntry),
    untracked: Type.Array(Type.String()),
    untrackedTotal: Type.Number(),
    untrackedTruncated: Type.Boolean(),
});

export const gitStatusDefinition = {
    codemodeExposure: "conditional",
    namespace: GIT_TOOL_NAMESPACE,
    outputSchema,
    name: GIT_STATUS_TOOL_NAME,
    label: "Git Status",
    description:
        "Inspect the Session checkout without optional index locks: branch, tracking state, operation, conflicts, and grouped changes.",
    promptSnippet: "git_status({ path?, includeUntracked?, maxUntracked? }): Inspect repository status as JSON.",
    parameters: PARAMETERS,
} as const;
