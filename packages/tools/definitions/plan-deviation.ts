import { Type, type Static } from "typebox";

const PARAMETERS = Type.Object(
    {
        target: Type.Optional(
            Type.Union([Type.Literal("plan"), Type.Literal("epic")], {
                description:
                    '"plan" (default) changes the active execution Plan. "epic" changes the current Plan\'s saved parent Epic.',
            }),
        ),
        supersededRequirement: Type.Optional(
            Type.String({
                minLength: 1,
                description:
                    "Quote one unique passage from the saved Plan or Epic. Required with replacementRequirement.",
            }),
        ),
        replacementRequirement: Type.Optional(
            Type.String({
                minLength: 1,
                description: "Exact replacement requirement. Required with supersededRequirement.",
            }),
        ),
        findingDecisions: Type.Optional(
            Type.Array(
                Type.Object(
                    {
                        findingId: Type.String({ minLength: 1 }),
                        decision: Type.Union([Type.Literal("deferred"), Type.Literal("wont_fix")]),
                        reason: Type.String({ minLength: 1 }),
                    },
                    { additionalProperties: false },
                ),
                {
                    description:
                        'For target "epic" only. Use saved open integration finding IDs and give a reason for each decision.',
                },
            ),
        ),
        reason: Type.Optional(Type.String({ minLength: 1, description: "Optional concise reason for the deviation." })),
    },
    { additionalProperties: false },
);

export const planDeviationDefinition = {
    name: "record_plan_deviation",
    exposure: "model-only",
    label: "Record Plan Deviation",
    description:
        "Ask the user to confirm a requirement replacement on the active execution Plan, or record a replacement, integration finding decisions, or both on the current Plan’s parent Epic.",
    parameters: PARAMETERS,
} as const;

export type PlanDeviationParameters = Static<typeof planDeviationDefinition.parameters>;
