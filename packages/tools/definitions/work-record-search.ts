import { Type } from "typebox";

export const WORK_RECORD_SEARCH_TOOL_NAME = "work_record_search";

const PARAMETERS = Type.Object(
    {
        query: Type.String({ minLength: 1, description: "Work Record search query." }),
    },
    { additionalProperties: false },
);

export const workRecordSearchDefinition = {
    name: WORK_RECORD_SEARCH_TOOL_NAME,
    label: "Work Record Search",
    description:
        "Search Work Record titles and summaries by meaning and keywords. Return up to 10 ranked matches with IDs, full summaries, completion mode, source Plans, and status labels.",
    promptSnippet: "Search current usable Work Records for planning context by query.",
    parameters: PARAMETERS,
} as const;
