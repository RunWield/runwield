import { Type } from "typebox";
import { WORK_KINDS } from "../routing.ts";
import { TRIAGE_COMPLEXITIES } from "../triage-report.ts";
import { stringLiteralUnion } from "./literal-union.ts";

export const PLAN_EXECUTION_AGENTS = ["engineer", "frontend-engineer"] as const;
export const PLAN_COLLABORATION_MODES = ["autonomous", "pair"] as const;

export const PLAN_CLEANUP_MODES = ["delete", "archive", "verify_and_archive"] as const;
export const PLAN_CLEANUP_ID_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$";
export const USER_VERIFICATION_NOTE = {
    pattern: "\\S",
    description:
        "The user's own nonblank note, after the user explicitly confirms verification. Only for verify_and_archive.",
};
const cleanupId = new RegExp(PLAN_CLEANUP_ID_PATTERN);

export function preparePlanCleanup<T>(input: Record<string, T>) {
    const { mode: requestedMode, id, userVerificationNote } = input;
    const mode = PLAN_CLEANUP_MODES.find((value) => value === requestedMode);
    if (!mode) {
        if (userVerificationNote !== undefined)
            throw new Error("A User Verification note is only for verify_and_archive.");
        return;
    }
    if (Object.keys(input).some((key) => !["mode", "id", "userVerificationNote"].includes(key)))
        throw new Error("Do not mix Plan cleanup with edits or review fields.");
    if (typeof id !== "string" || !cleanupId.test(id)) throw new Error("Cleanup requires a stable Plan ID.");
    if (mode === "verify_and_archive") {
        if (typeof userVerificationNote !== "string" || !userVerificationNote.trim())
            throw new Error("Provide the user's nonblank verification note after explicit confirmation.");
        return { mode, id, userVerificationNote: userVerificationNote.trim() } as const;
    }
    if (userVerificationNote !== undefined) throw new Error("A User Verification note is only for verify_and_archive.");
    return { mode, id } as const;
}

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
        deliveryBranch: Type.Optional(
            Type.String({ description: "For an Epic, set only if the user names a different integration branch." }),
        ),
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
    label: "Save, review or remove a Plan",
    exposure: "model-only",
    description:
        "Save a Plan draft or submit it for review. Give a name and the whole Markdown body, including verification instructions, to create a Plan. " +
        "Use the stable ID to update a Plan, and copy the hash from read_plan into expectedHash when replacing the body. " +
        "Omit mode to save quietly. Set mode to review to save supplied changes and open review, or pass only ID and mode to review the saved Plan unchanged. " +
        "Settings merge with saved values. An empty string or array clears a setting. Epic children plan from and deliver to the Epic branch. Set parentId to null to detach a child before targeting a different branch. " +
        "A Sequence review opens its children in dependency and order sequence. " +
        "Planner and Architect can use mode and stable ID only to delete an obsolete draft with no children, dependents or unpublished work, or to archive a non-draft. " +
        "Use verify_and_archive only after the user explicitly confirms verification and gives their userVerificationNote. Do not send edit fields with cleanup.",
    parameters: Type.Object(
        {
            id: Type.Optional(Type.String({ minLength: 1, description: "Stable Plan ID. Required for cleanup." })),
            name: Type.Optional(Type.String({ minLength: 1 })),
            body: Type.Optional(Type.String({ minLength: 1 })),
            expectedHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
            mode: Type.Optional(stringLiteralUnion(["review", ...PLAN_CLEANUP_MODES])),
            userVerificationNote: Type.Optional(Type.String(USER_VERIFICATION_NOTE)),
            type: Type.Optional(stringLiteralUnion(["change", "epic", "sequence"] as const)),
            parentId: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
            dependencies: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
            settings: Type.Optional(settings),
        },
        { additionalProperties: false },
    ),
} as const;
