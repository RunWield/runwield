import { Type } from "typebox";
import { WORK_KINDS } from "../routing.ts";
import { TRIAGE_COMPLEXITIES } from "../triage-report.ts";
import { stringLiteralUnion } from "./literal-union.ts";

export const PLAN_EXECUTION_AGENTS = ["engineer", "frontend-engineer"] as const;
export const PLAN_COLLABORATION_MODES = ["autonomous", "pair"] as const;

const settings = Type.Object(
    {
        summary: Type.Optional(Type.String()),
        workKind: Type.Optional(stringLiteralUnion([...WORK_KINDS, ""] as const)),
        complexity: Type.Optional(stringLiteralUnion([...TRIAGE_COMPLEXITIES, ""] as const)),
        affectedPaths: Type.Optional(Type.Array(Type.String())),
        tickets: Type.Optional(
            Type.Array(Type.Object({ url: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
        ),
        targetBranch: Type.Optional(Type.String()),
        executionAgent: Type.Optional(
            stringLiteralUnion([...PLAN_EXECUTION_AGENTS, ""] as const, {
                description:
                    "Use frontend-engineer only when the main outcome is visual or interactive browser UI. Otherwise use engineer.",
            }),
        ),
        collaborationRecommendation: Type.Optional(
            stringLiteralUnion([...PLAN_COLLABORATION_MODES, ""] as const, {
                description: "Use pair when user feedback between increments is useful. Otherwise use autonomous.",
            }),
        ),
        order: Type.Optional(Type.Union([Type.Number({ minimum: 0 }), Type.Literal("")])),
    },
    { additionalProperties: false },
);

export const writePlanDefinition = {
    name: "write_plan",
    label: "Save or review Plan",
    exposure: "model-only",
    description:
        "Save a Plan draft or submit it for review. Give a name and the whole Markdown body, including verification instructions, to create a Plan. " +
        "Use the stable ID to update a Plan, and copy the hash from read_plan into expectedHash when replacing the body. " +
        "Omit mode to save quietly. Set mode to review to save supplied changes and open review, or pass only ID and mode to review the saved Plan unchanged. " +
        "Settings merge with saved values. An empty string or array clears a setting. Set parentId to null to detach a child. " +
        "A Sequence review opens its children in dependency and order sequence.",
    parameters: Type.Object(
        {
            id: Type.Optional(Type.String({ minLength: 1 })),
            name: Type.Optional(Type.String({ minLength: 1 })),
            body: Type.Optional(Type.String({ minLength: 1 })),
            expectedHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
            mode: Type.Optional(Type.Literal("review")),
            type: Type.Optional(stringLiteralUnion(["change", "epic", "sequence"] as const)),
            parentId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
            dependencies: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
            settings: Type.Optional(settings),
        },
        { additionalProperties: false },
    ),
} as const;
