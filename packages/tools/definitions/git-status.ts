import { Type } from "typebox";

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

export const gitStatusDefinition = {
    name: GIT_STATUS_TOOL_NAME,
    label: "Git Status",
    description:
        "Read-only repository status returned as compact JSON: branch, OID, detached/unborn state, upstream ahead/behind, active Git operation, conflicted, staged, unstaged, and capped untracked paths. Runs against the Session cwd without optional index locks.",
    promptSnippet: "git_status({ path?, includeUntracked?, maxUntracked? }): Inspect repository status as JSON.",
    parameters: PARAMETERS,
} as const;
