import { Type } from "typebox";

const prototypeItemSchema = Type.Object(
    {
        id: Type.String({ minLength: 1 }),
        label: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
);

export const planPrototypeDefinition = {
    name: "plan_prototype",
    label: "Plan Prototype",
    exposure: "model-only",
    description:
        'Manage retained local HTML prototypes on a saved Plan or active Session. Pass planId for a Plan-scoped prototype ("scope" defaults to "product" for Product Planner and "technical" for Planner/Architect; technical prototypes do not reopen an accepted Product Agreement). Omit planId to attach or inspect Session-scoped prototypes on the active Session (for Ideator or pre-Plan exploration), or pass sourceSessionId to list/read prototypes from another Session in this Project. "screens" and "states" are optional and default to empty lists. Actions: submit (read a self-contained HTML file once and seal a revision), promote (copy a sealed revision of any Session-attached prototype in this Project onto a saved Plan regardless of which agent created it; sourceSessionId defaults to the active Session, revisionId defaults to latest, targetPrototypeId defaults to prototypeId, and scope follows the caller default), list (list active or retired prototypes), read (read a specific revision), retire (retire a prototype from the current review set).',
    parameters: Type.Object(
        {
            action: Type.Union([
                Type.Literal("submit"),
                Type.Literal("promote"),
                Type.Literal("list"),
                Type.Literal("read"),
                Type.Literal("retire"),
            ]),
            planId: Type.Optional(Type.String({ minLength: 1 })),
            sourceSessionId: Type.Optional(Type.String({ minLength: 1 })),
            targetPrototypeId: Type.Optional(Type.String({ minLength: 1 })),
            scope: Type.Optional(Type.Union([Type.Literal("product"), Type.Literal("technical")])),
            prototypeId: Type.Optional(Type.String({ minLength: 1 })),
            revisionId: Type.Optional(Type.String({ minLength: 1 })),
            filePath: Type.Optional(Type.String({ minLength: 1 })),
            title: Type.Optional(Type.String({ minLength: 1 })),
            screens: Type.Optional(Type.Array(prototypeItemSchema)),
            states: Type.Optional(Type.Array(prototypeItemSchema)),
            initHook: Type.Optional(Type.String({ minLength: 1 })),
            includeRetired: Type.Optional(Type.Boolean()),
            expectedRevision: Type.Optional(Type.String({ minLength: 1 })),
        },
        { additionalProperties: false },
    ),
} as const;
