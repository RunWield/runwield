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
        "Manage retained local HTML prototypes on a saved Plan. Actions: submit (read a self-contained HTML file once and seal a revision), list (list active or retired prototypes), read (read a specific revision), retire (retire a prototype from the current review set).",
    parameters: Type.Object(
        {
            action: Type.Union([
                Type.Literal("submit"),
                Type.Literal("list"),
                Type.Literal("read"),
                Type.Literal("retire"),
            ]),
            planId: Type.String({ minLength: 1 }),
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
