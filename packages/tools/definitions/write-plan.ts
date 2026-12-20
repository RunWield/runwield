import { Type } from "typebox";
import { stringLiteralUnion } from "./literal-union.ts";

export const writePlanDefinition = {
    name: "write_plan",
    label: "Save Plan draft",
    exposure: "model-only",
    description:
        "Save the whole Plan as Markdown, including verification instructions. Give a name and optional initial branch, Agent and collaboration settings for a new Plan. " +
        "For an existing Plan, supply its ID alone to read its body, status, parent ID, dependency statuses and hash. " +
        "To update it, supply its ID, body and exact expectedHash. " +
        "Use stable IDs for parents and dependencies. Saving does not approve the Plan or start execution.",
    parameters: Type.Object(
        {
            name: Type.Optional(Type.String({ minLength: 1 })),
            id: Type.Optional(Type.String({ minLength: 1 })),
            body: Type.Optional(Type.String({ minLength: 1 })),
            targetBranch: Type.Optional(Type.String({ minLength: 1 })),
            executionAgent: Type.Optional(stringLiteralUnion(["engineer", "frontend-engineer"] as const)),
            collaborationRecommendation: Type.Optional(stringLiteralUnion(["autonomous", "pair"] as const)),
            expectedHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
            type: Type.Optional(stringLiteralUnion(["change", "epic", "sequence"] as const)),
            parentId: Type.Optional(Type.String({ minLength: 1 })),
            dependencies: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        },
        { additionalProperties: false },
    ),
} as const;
